// local-markdown data files that are present but not regular files (parity with git-markdown): a companion
// record or an MP3 narration sidecar that is a symbolic link (or another non-regular entry) is offered, never
// followed, and refused by readMedia with git-markdown's codes and messages; never silently
// skipped. A link's target is never read (its companions are not listed).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { createPlugin } from '../../dist/sources/local-markdown/index.js';

const DATA = ['.geojson', '.mp3'];
const GEOJSON = JSON.stringify({ type: 'FeatureCollection', features: [] });
const RECORD = JSON.stringify({
  schema: 'data-companions/1',
  companions: [{ file: 'schools.shp.zip', kind: 'shapefile-zip' }],
});
const page = (id, body) => `---\nid: ${id}\npath: /${id}\ntitle: T\n---\n\n# T\n\n${body}\n`;

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function folderWith(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-lm-unreadable-'));
  dirs.push(root);
  for (const [file, value] of Object.entries(files)) {
    const target = path.join(root, ...file.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    if (value.symlink) await symlink(value.symlink, target);
    else if (value.fifo) execFileSync('mkfifo', [target]);
    else await writeFile(target, value);
  }
  return root;
}

const op = () => ({
  signal: new AbortController().signal,
  deadline: Date.now() + 60_000,
  limits: { maxItems: 100, maxPageBytes: 1 << 20, maxMediaBytes: 20 << 20, maxRequests: 100 },
  logger: { info() {}, warn() {} },
});

/** readPage of `nativeId` on a site with data files, and a readMedia for its handles. */
async function readWithData(root, nativeId) {
  const ctx = { sourceId: 'content', credentials: {}, logger: { info() {}, warn() {} } };
  const session = await createPlugin().create({ root }, ctx);
  const scan = await session.beginScan({ kind: 'all' }, op());
  const request = { scanId: scan.scanId, nativeId, pageId: nativeId, expectedRevision: null };
  const ready = await session.readPage({ ...request, authoringDefault: null, dataExtensions: DATA }, op());
  const media = (handle) => session.readMedia({ scanId: scan.scanId, nativeId, handle }, op());
  return { ready, media };
}

const LINK = {
  code: 'CONTENT_DATA_NOT_FOUND',
  message: (handle) => `${handle} is a symbolic link; links are not followed`,
  fix: 'Replace the link with the data file itself.',
};

test('a companion record that is a symbolic link is offered, not followed, and refused like git-markdown', async () => {
  const record = 'data/schools.geojson.companions.json';
  const root = await folderWith({
    'map.md': page('map', '[Schools](data/schools.geojson)'),
    'data/schools.geojson': GEOJSON,
    'data/real.json': RECORD,
    'data/schools.shp.zip': 'PK',
    [record]: { symlink: 'real.json' },
  });
  const { ready, media } = await readWithData(root, 'map');
  assert.equal(ready.kind, 'ready');
  // Offered (never skipped); the link's target is not read, so the companion it names is not listed.
  assert.deepEqual(
    ready.media.map((m) => m.handle),
    ['data/schools.geojson', record],
  );
  const refused = await media(record);
  assert.equal(refused.kind, 'error');
  assert.equal(refused.diagnostic.code, LINK.code);
  assert.equal(refused.diagnostic.message, LINK.message(record));
  assert.equal(refused.diagnostic.fix, LINK.fix);
});

test('an MP3 narration sidecar that is a symbolic link is offered and refused like git-markdown', async () => {
  const sidecar = 'audio/talk.mp3.source.json';
  const root = await folderWith({
    'talk.md': page('talk', '[Listen](audio/talk.mp3)'),
    'audio/talk.mp3': 'ID3-bytes',
    'audio/real.json': '{}',
    [sidecar]: { symlink: 'real.json' },
  });
  const { ready, media } = await readWithData(root, 'talk');
  assert.deepEqual(
    ready.media.map((m) => m.handle),
    ['audio/talk.mp3', sidecar],
  );
  const refused = await media(sidecar);
  assert.equal(refused.diagnostic.code, LINK.code);
  assert.equal(refused.diagnostic.message, LINK.message(sidecar));
});

test('a companion record that is neither a file nor a folder (a FIFO) is offered and refused', async () => {
  const record = 'data/schools.geojson.companions.json';
  const root = await folderWith({
    'map.md': page('map', '[Schools](data/schools.geojson)'),
    'data/schools.geojson': GEOJSON,
    [record]: { fifo: true },
  });
  const { ready, media } = await readWithData(root, 'map');
  assert.deepEqual(
    ready.media.map((m) => m.handle),
    ['data/schools.geojson', record],
  );
  const refused = await media(record);
  assert.equal(refused.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.equal(refused.diagnostic.message, `${record} is not a regular file`);
});

test('a regular record still lists its companions; a missing one is still absent', async () => {
  const root = await folderWith({
    'map.md': page('map', '[Schools](data/schools.geojson)'),
    'data/schools.geojson': GEOJSON,
    'data/schools.geojson.companions.json': RECORD,
    'data/schools.shp.zip': 'PK',
    'talk.md': page('talk', '[Listen](talk.mp3)'),
    'talk.mp3': 'ID3-bytes',
  });
  const map = await readWithData(root, 'map');
  assert.deepEqual(
    map.ready.media.map((m) => m.handle),
    ['data/schools.geojson', 'data/schools.geojson.companions.json', 'data/schools.shp.zip'],
  );
  const talk = await readWithData(root, 'talk');
  assert.deepEqual(
    talk.ready.media.map((m) => m.handle),
    ['talk.mp3'],
  );
});

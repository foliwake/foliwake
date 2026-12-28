// The size limits of a release's data files (src/publish/data-limit.ts): each file within its kind's limit on the
// site (`files.limits`), the release within `files.maxReleaseBytes`, with two
// guarantees: a first refusal in publish, preview, migration prepare or migration commit writes no object at all;
// a refusal after a rebase (the first attempt passed and uploaded, then the rebased composition is over the
// limit) writes nothing further, leaves refs/live.json as the other publisher made it, and the objects of the
// first attempt stay in the store, in no release.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, dbIn, editFile, live, makeWorkspace, open, readJson, writes } from './helpers.js';

after(cleanupAll);

const pointAt = (lon) => ({
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { name: 'x'.repeat(200) }, geometry: { type: 'Point', coordinates: [lon, 55] } },
  ],
});
const FILE_BYTES = JSON.stringify(pointAt(24)).length;
const pageLinking = (id, file) =>
  `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n\n[Layer](./data/${file})\n`;
const limited = (maxReleaseBytes) => ({ data: { allow: [], maxReleaseBytes } });
const MB = 1024 * 1024;
const geojsonLimit = (maxBytes) => ({ maxBytes, siteMaxBytes: maxBytes, ceilingBytes: 50 * MB });
const kindLimited = (maxBytes) => ({
  data: { allow: [], maxReleaseBytes: 50 * MB, limits: { geojson: geojsonLimit(maxBytes) } },
});

async function addDataPage(ws, id, lon) {
  await mkdir(path.join(ws, 'content', 'data'), { recursive: true });
  await writeFile(path.join(ws, 'content', 'data', `${id}.geojson`), JSON.stringify(pointAt(lon)));
  await writeFile(path.join(ws, 'content', `${id}.md`), pageLinking(id, `${id}.geojson`));
}

async function initialized(ws, store, options) {
  const publisher = await open(ws, store, options);
  const init = await publisher.init({ requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(init.state), JSON.stringify(init));
  return publisher;
}

function refusedWithoutWrites(result, store, from) {
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'PUBLISH_DATA_LIMIT');
  assert.match(
    result.message,
    /^The data files of this release take .* MB \(\d+ bytes\); this site allows .* MB \(\d+ bytes\)\. Remove or shrink/,
  );
  const raise =
    'raise "files.maxReleaseBytes" up to 1024 MB (1073741824 bytes): `foliwake site set files.maxReleaseBytes';
  assert.ok(result.message.includes(raise), result.message);
  assert.deepEqual(writes(store, from), [], 'no object was written');
}

test('publish and preview over the limit are refused before any upload', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await initialized(ws, store, limited(FILE_BYTES - 1));
  try {
    await addDataPage(ws, 'map', 24);
    let from = store.log.length;
    refusedWithoutWrites(await publisher.publish({ pages: ['map'], requestedBy: 'test' }), store, from);
    from = store.log.length;
    refusedWithoutWrites(await publisher.preview({ requestedBy: 'test' }), store, from);
  } finally {
    publisher.close();
  }
});

test('a page within the limit publishes; the limit counts each sha256 once', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await initialized(ws, store, limited(FILE_BYTES));
  try {
    await addDataPage(ws, 'map', 24);
    await writeFile(path.join(ws, 'content', 'twin.md'), pageLinking('twin', 'map.geojson'));
    const out = await publisher.publish({ pages: ['map', 'twin'], requestedBy: 'test' });
    assert.equal(out.state, 'committed', JSON.stringify(out));
  } finally {
    publisher.close();
  }
});

test('migration prepare and migration commit over the limit write nothing', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const roomy = await initialized(ws, store, limited(10 * FILE_BYTES));
  await addDataPage(ws, 'map', 24);
  assert.equal((await roomy.publish({ pages: ['map'], requestedBy: 'test' })).state, 'committed');
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const code = (await roomy.prepareCode({ requestedBy: 'test' })).codeRelease;
  const reviewed = await roomy.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(reviewed.state, 'done', JSON.stringify(reviewed));
  roomy.close();

  const tight = await open(ws, store, limited(FILE_BYTES - 1));
  try {
    let from = store.log.length;
    refusedWithoutWrites(await tight.prepareMigration({ codeRelease: code, requestedBy: 'test' }), store, from);
    from = store.log.length;
    const commit = await tight.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' });
    refusedWithoutWrites(commit, store, from);
  } finally {
    tight.close();
  }
});

test('a rebase over the limit writes nothing further and commits nothing; the first uploads stay', async () => {
  const store = createMemoryStore();
  const wsA = await makeWorkspace();
  const wsB = await makeWorkspace();
  let interleave = null;
  const hooks = {
    beforeCas: async () => {
      const fn = interleave;
      interleave = null;
      if (fn) await fn();
    },
  };
  const A = await initialized(wsA, store, { ...limited(FILE_BYTES + FILE_BYTES / 2), hooks });
  const B = await open(wsB, store, { dbPath: dbIn(wsB, 'b.sqlite'), ...limited(FILE_BYTES + FILE_BYTES / 2) });
  try {
    await addDataPage(wsA, 'east', 30);
    await addDataPage(wsB, 'west', 20);
    let afterB = null;
    let fromAfterB = 0;
    interleave = async () => {
      assert.equal((await B.publish({ pages: ['west'], requestedBy: 'test' })).state, 'committed');
      afterB = await readJson(store, 'refs/live.json');
      fromAfterB = store.log.length;
    };
    const from = store.log.length;
    const result = await A.publish({ pages: ['east'], requestedBy: 'test' });
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.code, 'PUBLISH_DATA_LIMIT');
    // After B: only A's first CAS, which lost (refs/live.json is B's below); then the refusal, with no write.
    const afterwards = writes(store, fromAfterB).map(([op, key]) => `${op} ${key}`);
    assert.deepEqual(afterwards, ['putIfMatch refs/live.json'], 'nothing written for the rebased composition');
    assert.deepEqual(await readJson(store, 'refs/live.json'), afterB, 'live is as the other publisher left it');
    const firstAttempt = writes(store, from)
      .map(([, key]) => key)
      .filter((key) => key.endsWith('.geojson'));
    assert.ok(firstAttempt.length > 0, 'the first attempt uploaded its data file');
    for (const key of firstAttempt) assert.equal((await store.get(key)).status, 'ok', `${key} stays stored`);
    assert.equal((await live(store)).cr.entries['/east'], undefined, 'the oversized composition is not live');
  } finally {
    A.close();
    B.close();
  }
});

test('a preview made under a higher kind limit is refused once the limit is lowered, writing nothing', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const roomy = await initialized(ws, store, kindLimited(10 * FILE_BYTES));
  await addDataPage(ws, 'map', 24);
  assert.equal((await roomy.publish({ pages: ['map'], requestedBy: 'test' })).state, 'committed');
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const code = (await roomy.prepareCode({ requestedBy: 'test' })).codeRelease;
  const reviewed = await roomy.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(reviewed.state, 'done', JSON.stringify(reviewed));
  roomy.close();

  const tight = await open(ws, store, kindLimited(FILE_BYTES - 1));
  try {
    const from = store.log.length;
    const commit = await tight.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' });
    assert.equal(commit.state, 'failed', JSON.stringify(commit));
    assert.equal(commit.code, 'PUBLISH_DATA_LIMIT');
    const over = `"data/map.geojson" is ${FILE_BYTES} B`;
    assert.match(commit.message, /^"data\/map\.geojson" is .* \(\d+ bytes\), over this site's geojson limit of /);
    assert.ok(commit.message.includes(`(${FILE_BYTES} bytes)`), over);
    assert.deepEqual(writes(store, from), [], 'no object was written');
  } finally {
    tight.close();
  }
});

test('the refusals: exact bytes, and a raise is suggested only while the installation ceiling allows one', async () => {
  const { refuseOversizedData } = await import('../../dist/publish/data-limit.js');
  const { resolveDataSettings } = await import('../../dist/sites/file-settings.js');
  const entry = (bytes) => ({
    metadata: { files: { 'a.mp3': { sha256: 'a', ext: 'mp3', kind: 'audio', type: 'audio/mpeg', bytes } } },
  });
  const refusal = (entries, settings) => {
    try {
      refuseOversizedData(entries, settings);
    } catch (error) {
      return error;
    }
    return assert.fail('expected a refusal');
  };
  const release = refusal([entry(100)], { allow: [], maxReleaseBytes: 99 });
  assert.match(release.message, /take 0\.0 MB \(100 bytes\); this site allows 0\.0 MB \(99 bytes\)/);
  const atCeiling = resolveDataSettings({ files: { limits: { audio: { maxBytes: 200 * MB } } } });
  const over = refusal([entry(200 * MB + 1)], atCeiling);
  assert.doesNotMatch(over.message, /raise/);
  assert.match(over.message, /this installation allows at most 200 MB \(209715200 bytes\) per audio file\.$/);
  const below = refusal([entry(21 * MB)], resolveDataSettings({ files: {} }));
  assert.match(below.message, /Replace the file, or raise "files\.limits\.audio\.maxBytes" up to 200 MB/);
});

test('a video of a page is held to what delivers the site, behind a pointer too; no other kind is', async () => {
  const { dataLimit } = await import('../../dist/publish/data-limit.js');
  const { resolveDataSettings } = await import('../../dist/sites/file-settings.js');
  const entryWith = (file) => ({
    page_id: 'turn',
    metadata: { files: { 'clips/turn': { ...file, bytes: 150 * MB } } },
  });
  const video = { sha256: 'a'.repeat(64), ext: 'mp4', kind: 'video', type: 'video/mp4', pointer: true };
  const audio = { ...video, ext: 'mp3', kind: 'audio', type: 'audio/mpeg' };
  const settings = resolveDataSettings({
    files: { allow: ['video'], limits: { video: { maxBytes: 200 * MB }, audio: { maxBytes: 200 * MB } } },
  });
  const check = (file, delivery) => dataLimit(settings, undefined, delivery).checkDataLimit([entryWith(file)]);
  const worker = { maxBytes: 100 * MB, isStated: false };
  assert.throws(() => check(video, worker), {
    code: 'PUBLISH_DATA_LIMIT',
    message: /"clips\/turn" of the page "turn"/,
  });
  assert.doesNotThrow(() => check(video, null), 'nothing is known that limits it');
  assert.doesNotThrow(() => check(audio, worker));
});

test('a site that dropped `files` still holds the data files of its entries to the installation ceilings', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const roomy = await initialized(ws, store, kindLimited(10 * FILE_BYTES));
  await addDataPage(ws, 'map', 24);
  assert.equal((await roomy.publish({ pages: ['map'], requestedBy: 'test' })).state, 'committed');
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const code = (await roomy.prepareCode({ requestedBy: 'test' })).codeRelease;
  const reviewed = await roomy.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(reviewed.state, 'done', JSON.stringify(reviewed));
  roomy.close();

  const fileCeilings = { maxReleaseBytes: 1024 * MB, maxBytes: { geojson: FILE_BYTES - 1 } };
  const withoutFiles = await open(ws, store, { fileCeilings });
  try {
    const from = store.log.length;
    const commit = await withoutFiles.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' });
    assert.equal(commit.state, 'failed', JSON.stringify(commit));
    assert.equal(commit.code, 'PUBLISH_DATA_LIMIT');
    assert.match(commit.message, /over this site's geojson limit/);
    assert.deepEqual(writes(store, from), [], 'no object was written');
  } finally {
    withoutFiles.close();
  }
  const { dataLimit } = await import('../../dist/publish/data-limit.js');
  assert.doesNotThrow(() => dataLimit(null).checkDataLimit([{ metadata: {} }]), 'a site without data files: no check');
});

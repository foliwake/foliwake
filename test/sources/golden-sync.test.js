// Safety test: one local-markdown sync frozen before
// sources/coordinator.ts was cut into modules. Compared with test/fixtures/golden/sync-5d0c6cc.json:
// the result (status, items, diagnostics), the sync hooks in order, the phase paths with their counts,
// and the state the sync leaves: every file under the source's state directory (JSON text exactly,
// other files by size and SHA-256), the identity bindings and the latest attempt.
// The clock is fixed; the temporary directory, configuration digest and snapshot names are normalised.
// Regenerate deliberately (and review the diff) with FOLIWAKE_UPDATE_GOLDENS=1.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { readIdentityFile } from '../../dist/sources/identity.js';
import { readLatestAttempts } from '../../dist/sources/attempts.js';
import { withTimings } from '../../dist/observability/timings.js';
import { NO_PUBLISHED, REPO, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

const GOLDEN = path.join(REPO, 'test/fixtures/golden/sync-5d0c6cc.json');
const UPDATE = process.env.FOLIWAKE_UPDATE_GOLDENS === '1';
const START = Date.parse('2026-10-19T00:00:00Z');

const dirs = [];
let registry;
after(() => Promise.all(dirs.map(removeDir)));

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Every file under `root`: JSON as text, other files by size and digest. The paths, sorted. The page cache
// (src/content/page-cache.ts) is left out: its entries are keyed by the engine build and timestamped, and
// losing them changes nothing but time; test/sources/page-cache-sync.test.js covers what a sync puts there.
async function stateTree(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  const tree = {};
  for (const file of files.sort()) {
    const key = path.relative(root, file).split(path.sep).join('/');
    if (key.endsWith('.sqlite') || key.includes('.sqlite-') || key.startsWith('cache/pages/')) continue;
    const bytes = await readFile(file);
    tree[key] = key.endsWith('.json') ? bytes.toString('utf8') : { size: bytes.length, sha256: sha256(bytes) };
  }
  return tree;
}

async function runOnce(label) {
  const dir = await tempDir(`golden-sync-${label}`);
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [
    { file: 'index.md', id: 'home', pagePath: '/', title: 'Home' },
    { file: 'help/intro.md', id: 'intro', pagePath: '/help/intro', title: 'Help intro', image: '../images/road.jpg' },
  ]);
  const sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }];
  const site = makeSite({ dir, sources, registry });
  let clock = START;
  const hooks = [];
  const record = (name) => (event) => hooks.push(`${name} ${event.source} ${event.sequence}`);
  const options = {
    registry,
    publishedPages: NO_PUBLISHED,
    now: () => new Date((clock += 1000)),
    hooks: {
      afterAccept: record('afterAccept'),
      beforeSelect: record('beforeSelect'),
      afterBindings: record('afterBindings'),
    },
  };
  let phases;
  const result = await withTimings(
    'sync',
    () => syncSource(site, 'content', options),
    (report) => {
      phases = report.phases.map((phase) => `${phase.path} x${phase.count}`);
    },
  );
  const identity = await readIdentityFile(site.dbPath, site.id);
  const attempts = Object.fromEntries(await readLatestAttempts(site.dbPath, site.id));
  return normalised(dir, {
    result: { status: result.status, snapshot: result.snapshot, items: result.items, diagnostics: result.diagnostics },
    hooks,
    phases,
    bindings: identity.bindings,
    attempts,
    state: await stateTree(site.stateDir),
  });
}

// What differs between runs by design: the temporary directory, the configuration digest (it covers
// the resolved absolute root) and the random snapshot names, numbered in order of appearance.
function normalised(dir, value) {
  let text = JSON.stringify(value).replaceAll(dir, '<dir>');
  const digest = value.attempts.content?.latest.config_digest;
  if (digest) text = text.replaceAll(digest, '<config-digest>');
  const names = new Map();
  text = text.replace(/ss_[0-9a-f]{32}/g, (name) => {
    if (!names.has(name)) names.set(name, `ss_${names.size + 1}`);
    return names.get(name);
  });
  return JSON.parse(text);
}

let first;
let second;
before(async () => {
  const deployment = await tempDir('golden-sync-plugins');
  dirs.push(deployment);
  registry = await registryOf(await installPlugins(deployment));
  first = await runOnce('a');
  second = await runOnce('b');
  if (UPDATE) await writeFile(GOLDEN, `${JSON.stringify(first, null, 1)}\n`);
});

test('the sync is deterministic within the harness (two runs, identical output)', () => {
  assert.deepEqual(second, first);
});

test('the sync selected its snapshot', () => {
  assert.equal(first.result.status, 'selected', JSON.stringify(first.result.diagnostics));
});

test('result, hooks, phases, bindings, attempt and state files: as frozen', async () => {
  const golden = JSON.parse(await readFile(GOLDEN, 'utf8'));
  for (const key of ['result', 'hooks', 'phases', 'bindings', 'attempts'])
    assert.deepEqual(first[key], golden[key], key);
  assert.deepEqual(Object.keys(first.state), Object.keys(golden.state), 'the same state files');
  assert.deepEqual(first.state, golden.state);
});

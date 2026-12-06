// The write-path audit of a storage move: every place the engine writes a site's storage, and why a move
// cannot lose that write. The switch copies the last changes under the site's deploy lock and state lease
// (src/operations/storage-move/switch.ts); a writer that holds neither is caught by the sweep after the
// commit: a write-once object is copied, a changed ref is a warning. A new call site fails here until it is
// classified. Then the sweep itself, on real storage: a file and a ref written to the old storage right
// after the commit (a writer outside the locks).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import {
  finished,
  freshBucket,
  ok,
  readJsonKey,
  s3Config,
  s3Target,
  seaweed,
  skipStore,
  snapshotOf,
  startMove,
  storeOf,
  twoLiveSites,
  withCore,
} from './storage-move-site.js';

/**
 * Each file that writes a site's storage (outside the store adapters, which implement the writes), and how
 * a move covers it:
 *   lease    under the site's state lease (the publisher's and the branch manager's state lock): the final
 *            pass excludes it, and a write accepted later sees the new settings or is fenced;
 *   binding  `site.json`, create-only, written at a site's first release or adoption: never copied (the
 *            move writes the new storage's own);
 *   move     the move's own writes to the new storage;
 *   probe    test files under `_probe/`: never copied;
 *   sweep    outside the lease: the sweep copies a write-once object, warns about a changed ref.
 */
const WRITERS = {
  // Release records, blobs, media, code: putImmutable from the publisher's commit and the branch manager.
  'packages/versioned-repository/src/foliwake-records/writes.ts': 'lease',
  // refs/live.json and refs/preview.json: the publisher's CAS, inside its operation's state lock.
  'packages/versioned-repository/src/foliwake-records/ref-write.ts': 'lease',
  // Branch refs, host claims and deletions: the branch manager, under its state lock.
  'src/branches/branch-cas.ts': 'lease',
  'src/branches/branch-hosts.ts': 'lease',
  'src/branches/deletion.ts': 'lease',
  // Provenance records: written by the publisher's commit (src/publish/commit.ts), under its state lock.
  'src/sources/provenance.ts': 'lease',
  // Named versions (the dashboard's history names): no state lock. Changed after the final pass, the
  // sweep warns (STORAGE_MOVE_LATE_WRITE) and the owner names the version again.
  'src/history/names.ts': 'sweep',
  'src/sites/binding.ts': 'binding',
  'src/operations/storage-move/transfer.ts': 'move',
  'src/operations/storage-move/target-check.ts': 'probe',
};

const ADAPTERS = ['packages/versioned-repository/src/store/', 'src/store/'];
const WRITE_CALL = /\.(putCreateOnly|putIfMatch)\(|\bputImmutable\(/;

async function sourceFiles() {
  const files = [];
  for (const root of ['src', 'packages']) {
    for (const entry of await readdir(path.join(PROJECT_ROOT, root), { recursive: true, withFileTypes: true })) {
      const file = path.relative(PROJECT_ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
      if (!entry.isFile() || !file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
      if (file.includes('/dist/') || file.includes('node_modules') || ADAPTERS.some((dir) => file.startsWith(dir)))
        continue;
      if (root === 'packages' && !file.includes('/src/')) continue;
      files.push(file);
    }
  }
  return files;
}

const isCode = (line) => !/^\s*(\/\/|\*|\/\*)/.test(line);

test('every file that writes a site storage is classified; no new writer goes unseen', async () => {
  const writers = [];
  for (const file of await sourceFiles()) {
    const text = await readFile(path.join(PROJECT_ROOT, file), 'utf8');
    if (text.split('\n').some((line) => isCode(line) && WRITE_CALL.test(line))) writers.push(file);
  }
  assert.deepEqual(writers.sort(), Object.keys(WRITERS).sort());
});

const made = [];
let fixture;

describe('the sweep after the commit, on real storage', { skip: skipStore, timeout: 600_000 }, () => {
  before(async () => {
    fixture = await twoLiveSites(made);
  });
  after(async () => {
    moveTestHooks.atPhase = undefined;
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    await fixture?.project.cleanup();
  });

  test('a file written to the old storage after the commit is copied; a changed ref is a warning', async () => {
    const from = await storeOf(fixture.project.file, 'b');
    const bucket = await freshBucket(made);
    const old = openStore(from);
    moveTestHooks.atPhase = async (phase) => {
      if (phase !== 'committed') return;
      await old.putCreateOnly('media/late-writer.bin', Buffer.from('written outside the locks'));
      const names = { schema: 'named-versions/1', versions: {} };
      await old.putCreateOnly('history/named-versions.json', Buffer.from(JSON.stringify(names)), 'application/json');
    };
    let done;
    try {
      done = await withCore(fixture.project.file, async (core) =>
        ok(await finished(core, await startMove(core, 'b', s3Target(bucket))), 'move'),
      );
    } finally {
      moveTestHooks.atPhase = undefined;
    }
    const moved = await snapshotOf(s3Config(bucket));
    assert.ok('media/late-writer.bin' in moved, 'the late file is in the new storage');
    assert.equal(done.warnings, undefined, 'the operation row carries no warning');
    const { move } = await withCore(fixture.project.file, (core) => core.sites.storageMove({ site: 'b' }));
    assert.equal(move.state, 'done');
    assert.equal(await readJsonKey(s3Config(bucket), 'history/named-versions.json'), null, 'a late ref is not carried');
    assert.deepEqual(
      move.warnings.map((warning) => warning.code),
      ['STORAGE_MOVE_LATE_WRITE'],
    );
  });
});

// The write-path audit of a storage move: every place the engine writes a site's storage, and why a move
// cannot lose that write. Every writer holds the site's state lease and checks the site's binding again
// inside it, right before it writes (src/sites/binding-guard.ts); the switch copies the last changes under
// that lease and the deploy lock, then fences the old storage. A new call site fails here until it is
// classified. Then writers racing the switch, on real storage: a publisher opened before the fence and used
// after the move is refused; named versions created, renamed and removed during the move are kept or refused
// to be tried again; a file written to the old storage after the commit (outside any lease) is copied.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { NameProblem, NamedVersions } from '../../dist/history/names.js';
import { namesOptionsOf } from '../../dist/history/names-lease.js';
import { openSitePublisher } from '../../dist/operations/site-content.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import {
  finished,
  freshBucket,
  previewAndPublish,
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
 *   lease    under the site's state lease, the binding checked again inside it right before the write
 *            (src/sites/binding-guard.ts): the final pass excludes it, and a writer that opened with the old
 *            settings and got the lease after the fence is refused (SITE_STATE_CONFLICT);
 *   binding  `site.json`, create-only, written at a site's first release or adoption: never copied (the
 *            move writes the new storage's own);
 *   move     the move's own writes to the new storage (and a cancelled move back's refs put back into the
 *            old copy, which no site uses then);
 *   probe    test files under `_probe/`: never copied;
 *   sweep    outside the lease: the sweep copies a write-once object, warns about a changed ref;
 *   upload   outside the lease: upload records (sessions, claims, receipts: records.ts isMovedKey) are not moved;
 *            the media objects uploads write are write-once, copied by the passes and the sweep, and an answer that
 *            a file is stored is given only while the storage is still the site's (src/http/files-routes.ts
 *            requireSameStorage), so a write that missed the sweep is uploaded again;
 *   catalog  under the lease and the binding check (src/catalog/site-catalog.ts, the only way to a commit), and never
 *            copied: a move of a site with a catalog is refused, so what a move could meet is a late write of a
 *            bootstrap that lost its writer (catalog-write-fence.test.js, storage-move-protected-keys.test.js,
 *            docs/contracts/media-catalog.md §2.4);
 *   backup   the bucket of the instance's encrypted copies. Before anything is written there it is refused when it has
 *            a site.json or refs/live.json (src/server/backup/remote/own-storage.ts), unless the key may not look; that
 *            is told then. Every name written is new or the instance's own, below its folder.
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
  // Named versions (the dashboard's history names): each change inside the state lease (names-lease.ts).
  'src/history/names.ts': 'lease',
  'src/sites/binding.ts': 'binding',
  'src/operations/storage-move/transfer.ts': 'move',
  'src/operations/storage-move/saved-refs.ts': 'move',
  'src/operations/storage-move/target-check.ts': 'probe',
  // Uploads (file-layer §6.2): media objects create-only (single.ts), their records (store-json.ts).
  'src/files/upload/single.ts': 'upload',
  'src/files/upload/store-json.ts': 'upload',
  'src/files/upload/complete.ts': 'upload',
  'src/files/upload/parts.ts': 'upload',
  // Data files a preview or publish streams in: the publisher's commit, under its state lock.
  'src/publish/upload-files.ts': 'lease',
  // Collection versions a source sync derives (structured-content.md §5.5): create-only, content-addressed objects
  // under collections/v1/, written outside the lease by the sync before its selection; the sweep copies them.
  'src/collections/version-store.ts': 'sweep',
  // Collection delivery heads and artifacts: collection release commands use release-lease.ts to lock and check the binding.
  'src/collections/release-storage.ts': 'lease',
  // Usage indexes of site releases (structured-content.md §6.9): create-only caches under bindings/v1/, written outside
  // the lease by a status read; the sweep copies them, and one that is missing is built again from the uses records.
  'src/bindings/usage-cache.ts': 'sweep',
  // The media catalog journal: candidates and genesis create-only, the root by a conditional write, all in one file.
  'src/catalog/journal/io.ts': 'catalog',
  // Copies of the instance's archive, new objects only (upload.ts), and the record of the last good one.
  'src/server/backup/remote/backup-bucket.ts': 'backup',
  'src/server/backup/remote/conditions.ts': 'backup', // over the small objects of a check
  'src/server/backup/remote/upload.ts': 'backup',
};

const ADAPTERS = ['packages/versioned-repository/src/store/', 'src/store/'];
const STORE_WRITE = /\.(putCreateOnly|putIfMatch|putStreamCreateOnly|completeMultipartCreateOnly|putPart)\(/;
const IMMUTABLE_WRITE = /\b(putImmutable(Stream)?|createImmutable)\(/;
const isWriteCall = (line) => STORE_WRITE.test(line) || IMMUTABLE_WRITE.test(line);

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
    if (text.split('\n').some((line) => isCode(line) && isWriteCall(line))) writers.push(file);
  }
  assert.deepEqual(writers.sort(), Object.keys(WRITERS).sort());
});

const made = [];
let fixture;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PROVED = async () => ({ liveFrom: new Date().toISOString(), timeQuality: 'exact', event: 'content_publish' });

describe('writers that race the switch, on real storage', { skip: skipStore, timeout: 600_000 }, () => {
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

  const settingsOf = (site) => withCore(fixture.project.file, (_core, runtime) => runtime.siteSettings(site));
  const liveOf = async (config) => (await readJsonKey(config, 'refs/live.json')).site_release;

  test('a publisher opened before the fence and used after the sweep is refused; a late file is copied', async () => {
    const from = await storeOf(fixture.project.file, 'b');
    const first = await liveOf(from);
    const second = await withCore(fixture.project.file, (core) => previewAndPublish(core, 'b', fixture.project.root));
    const settings = await settingsOf('b');
    const opened = await openSitePublisher({
      config: settings,
      contentRoot: settings.contentRoot,
      sourceRoots: null,
      intent: 'use',
    });
    const bucket = await freshBucket(made);
    moveTestHooks.atPhase = async (phase) => {
      if (phase === 'committed') await openStore(from).putCreateOnly('media/late-writer.bin', Buffer.from('late'));
    };
    try {
      await withCore(fixture.project.file, async (core) =>
        ok(await finished(core, await startMove(core, 'b', s3Target(bucket))), 'move'),
      );
    } finally {
      moveTestHooks.atPhase = undefined;
    }
    const before = await snapshotOf(from);
    try {
      // A rollback with the old settings: without the check inside the lease, it would move live back in the
      // old storage.
      await assert.rejects(opened.publisher.rollback({ to: first, expectLive: second }), {
        code: 'SITE_STATE_CONFLICT',
      });
    } finally {
      opened.publisher.close();
    }
    assert.deepEqual(await snapshotOf(from), before, 'nothing was written to the old storage');
    assert.equal(await liveOf(s3Config(bucket)), second, 'live in the new storage is as it was');
    assert.ok('media/late-writer.bin' in (await snapshotOf(s3Config(bucket))), 'the late file was copied');
  });

  const namesTitle = 'named versions changed while the move runs: kept, or refused to be tried again';
  test(namesTitle, async () => {
    const names = async (site) => new NamedVersions(namesOptionsOf(await settingsOf(site)));
    const from = await storeOf(fixture.project.file, 'a');
    const first = await liveOf(from);
    const second = await withCore(fixture.project.file, (core) => previewAndPublish(core, 'a', fixture.project.root));
    const oldNames = await names('a');
    const one = await oldNames.set({ release: first, name: 'one', expected: null, prove: PROVED });
    const revisions = {};
    let racing = [];
    moveTestHooks.atPhase = async (phase) => {
      if (phase === 'copied') {
        // During the copy: into the old storage, under the lease; the final pass carries them over.
        revisions.uno = (
          await oldNames.set({ release: first, name: 'uno', expected: one.version.revision, prove: PROVED })
        ).version.revision;
        revisions.two = (
          await oldNames.set({ release: second, name: 'two', expected: null, prove: PROVED })
        ).version.revision;
      }
      if (phase === 'final') {
        // Under the switch's lease: they wait for it, then find the site moved.
        const rename = oldNames.set({ release: first, name: 'eins', expected: revisions.uno, prove: PROVED });
        const remove = oldNames.remove({ release: second, expected: revisions.two });
        racing = [rename, remove].map((change) =>
          change.then(
            () => 'saved',
            (error) => error,
          ),
        );
        await sleep(500);
      }
    };
    const bucket = await freshBucket(made);
    try {
      await withCore(fixture.project.file, async (core) =>
        ok(await finished(core, await startMove(core, 'a', s3Target(bucket))), 'move'),
      );
    } finally {
      moveTestHooks.atPhase = undefined;
    }
    for (const outcome of await Promise.all(racing)) {
      assert.ok(outcome instanceof NameProblem, `refused, not lost: ${outcome}`);
      assert.deepEqual([outcome.status, outcome.code], [503, 'NAMES_STORAGE_MOVED']);
    }
    const kept = await (await names('a')).all();
    assert.deepEqual(
      kept.map((v) => [v.release, v.name]).sort(),
      [
        [first, 'uno'],
        [second, 'two'],
      ].sort(),
      'kept',
    );
    const newNames = await names('a');
    await newNames.set({ release: first, name: 'eins', expected: revisions.uno, prove: PROVED });
    await newNames.remove({ release: second, expected: revisions.two });
    const after = await (await names('a')).all();
    assert.deepEqual(
      after.map((v) => [v.release, v.name]),
      [[first, 'eins']],
      'tried again: in the new storage',
    );
    const { move } = await withCore(fixture.project.file, (core) => core.sites.storageMove({ site: 'a' }));
    assert.equal(move.warnings, undefined, 'nothing was left behind in the old storage');
  });
});

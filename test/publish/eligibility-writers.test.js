// The eligibility index each writer of a site release writes (eligibility index design §8), through the
// real publisher: init, publish, unpublish, full rollback, code promotion and rollback, migration prepare and
// commit, preview and unpreview. After each: the head's index equals the independent walk of its chain,
// byte for byte canonical. Also a lost CAS (the rebase builds a new root from its new parent) and a crash
// before the CAS (only orphans; recovery commits the identical release, root included).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { assertIndexMatchesWalk, readIndex } from '../eligibility-index/store-helpers.js';
import {
  cleanupAll,
  commitCode,
  dbIn,
  editFile,
  live,
  makeWorkspace,
  open,
  readJson,
  setup,
  writeContent,
} from './helpers.js';

after(cleanupAll);

const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };

/** An audio file of random bytes behind an ID3 signature (all the audio check reads). */
async function addAudio(ws, name) {
  await mkdir(path.join(ws, 'content', 'audio'), { recursive: true });
  const file = Buffer.concat([Buffer.from('ID3'), randomBytes(64)]);
  await writeFile(path.join(ws, 'content', 'audio', `${name}.mp3`), file);
}

/** A page `id` that links each audio file named. */
async function audioPage(ws, id, names) {
  for (const name of names) await addAudio(ws, name);
  const links = names.map((name) => `[${name}](./audio/${name}.mp3)`).join('\n\n');
  await writeContent(ws, `${id}.md`, `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n\n${links}\n`);
}

const committed = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};

const mediaOf = (cr) => Object.values(cr.entries).flatMap((entry) => entry.media.map((key) => key.slice(6)));
const indexWrites = (store, from) =>
  store.log.slice(from).filter(([op, key]) => op === 'putCreateOnly' && key.includes('eligibility/'));

async function liveHead(store, label) {
  const { ref } = await live(store);
  return (await assertIndexMatchesWalk(store, 'live', ref.site_release, undefined, label)).sr;
}

async function previewHead(store, label) {
  const ref = await readJson(store, 'refs/preview.json');
  return (await assertIndexMatchesWalk(store, 'preview', ref.site_release, undefined, label)).sr;
}

async function liveSets(store) {
  const sr = await liveHead(store);
  return (await readIndex(store, 'live', sr.eligibility.root, sr.site)).sets;
}

test('init, publish, unpublish, full rollback: exact live sets; no index object when nothing is added', async () => {
  const { ws, store, publisher, init } = await setup({ data: DATA });
  const first = await liveHead(store, 'init');
  assert.deepEqual(await liveSets(store), { code: [init.codeRelease], media: [] }, 'init: its code, no media');
  assert.equal(first.eligibility.epoch, 0);

  await audioPage(ws, 'a', ['a1', 'a2']);
  const pA = committed(await publisher.publish({ pages: ['a'], requestedBy: 'test' }));
  const atA = await live(store);
  await audioPage(ws, 'b', ['b1']);
  committed(await publisher.publish({ pages: ['a', 'b'], requestedBy: 'test' }));
  const atB = await live(store);
  const sets = await liveSets(store);
  assert.deepEqual(sets.media, [...mediaOf(atB.cr)].sort(), 'publish: every listed media file');

  const rollbackMark = store.log.length;
  committed(await publisher.rollback({ to: pA.siteRelease, requestedBy: 'test' }));
  const rolled = await liveHead(store, 'rollback');
  assert.equal(rolled.eligibility.root, atB.sr.eligibility.root, 'the cumulative root, never the target root');
  assert.notEqual(rolled.eligibility.root, atA.sr.eligibility.root);
  const onlyB = mediaOf(atB.cr).find((m) => !mediaOf(atA.cr).includes(m));
  assert.ok((await liveSets(store)).media.includes(onlyB), 'a file published after the target stays eligible');
  assert.deepEqual(indexWrites(store, rollbackMark), [], 'a full rollback writes no index object');

  const mark = store.log.length;
  committed(await publisher.unpublish({ pages: ['a'], requestedBy: 'test' }));
  const unpublished = await liveHead(store, 'unpublish');
  assert.equal(unpublished.eligibility.root, atB.sr.eligibility.root, 'unpublish names the base root');
  assert.deepEqual(indexWrites(store, mark), [], 'and writes no index object');
  publisher.close();
});

test('code promotion adds its code id; a code rollback keeps the root', async () => {
  const { ws, store, publisher, init } = await setup({ data: DATA });
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* v2 */\n`);
  commitCode(ws, 'v2');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  committed(await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' }));
  const promoted = await liveHead(store, 'promote');
  assert.deepEqual((await liveSets(store)).code, [init.codeRelease, prepared.codeRelease].sort());

  const mark = store.log.length;
  committed(await publisher.rollbackCode({ to: init.codeRelease, requestedBy: 'test' }));
  const rolled = await liveHead(store, 'code rollback');
  assert.equal(rolled.eligibility.root, promoted.eligibility.root);
  assert.deepEqual(indexWrites(store, mark), []);
  publisher.close();
});

test('preview: no code id; migration prepare: its code; migration commit: never the preview root', async () => {
  const { ws, store, publisher, init } = await setup({ data: DATA });
  await audioPage(ws, 'a', ['a1']);
  committed(await publisher.publish({ pages: ['a'], requestedBy: 'test' }));
  // A preview-only page with its own media.
  await audioPage(ws, 'draft', ['d1']);
  committed(await publisher.preview({ pages: ['a', 'draft'], requestedBy: 'test' }));
  const preview = await previewHead(store, 'preview');
  const previewSets = (await readIndex(store, 'preview', preview.eligibility.root, preview.site)).sets;
  assert.deepEqual(previewSets.code, [], 'an ordinary preview adds no code id');
  const liveMedia = mediaOf((await live(store)).cr);
  const draftMedia = previewSets.media.filter((m) => !liveMedia.includes(m));
  assert.equal(draftMedia.length, 1, 'the preview-only file is in the preview set');

  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* migration */\n`);
  commitCode(ws, 'migration');
  const code = (await publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
  const prepared = committed(await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' }));
  const migrationPreview = await previewHead(store, 'migration prepare');
  assert.equal(migrationPreview.preview_update, 'migration');
  const migrationSets = (await readIndex(store, 'preview', migrationPreview.eligibility.root, migrationPreview.site))
    .sets;
  assert.deepEqual(migrationSets.code, [code], 'a migration preview adds its code id');

  committed(await publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' }));
  const sets = await liveSets(store);
  assert.deepEqual(sets.code, [init.codeRelease, code].sort(), 'artifact.id is in the live code set');
  assert.ok(!sets.media.includes(draftMedia[0]), 'preview-only media never reach the live root');
  publisher.close();
});

test('unpreview: the preview parent sets and the selected composition; code unchanged', async () => {
  const { ws, store, publisher } = await setup({ data: DATA });
  await audioPage(ws, 'a', ['a1']);
  committed(await publisher.publish({ pages: ['a'], requestedBy: 'test' }));
  await audioPage(ws, 'draft', ['d1']);
  committed(await publisher.preview({ pages: ['a', 'draft'], requestedBy: 'test' }));
  const before = await previewHead(store, 'preview');
  const expectPreview = (await readJson(store, 'refs/preview.json')).site_release;
  committed(await publisher.unpreview({ path: '/draft', expectPreview, requestedBy: 'test' }));
  const after = await previewHead(store, 'unpreview');
  assert.equal(after.eligibility.root, before.eligibility.root, 'sets only grow: the left page stays eligible');
  publisher.close();
});

test('lost CAS: the content publish rebases and builds its root from the new parent', async () => {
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
  const A = await open(wsA, store, { hooks, data: DATA });
  committed(await A.init({}));
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite'), data: DATA });
  await audioPage(wsA, 'a', ['a1']);
  await audioPage(wsB, 'b', ['b1']);
  let firstAttempt = null;
  interleave = async () => {
    firstAttempt = (await readJson(store, 'refs/live.json')).site_release;
    committed(await B.publish({ pages: ['b'], requestedBy: 'test' }));
  };
  const result = committed(await A.publish({ pages: ['a'], requestedBy: 'test' }));
  assert.ok(
    A.history(result.operationId).some((h) => h.state === 'rebasing'),
    'A lost its CAS and rebased',
  );
  const head = await liveHead(store, 'after the rebase');
  const media = (await liveSets(store)).media;
  assert.equal(media.length, 2, 'both publishes are in the rebased root');
  assert.notEqual(head.parent, firstAttempt, 'built on the new parent');
  A.close();
  B.close();
});

test('crash before the CAS: orphans only; recovery commits the identical release and root', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  let armed = false;
  const hooks = {
    beforeCas: async () => {
      if (armed) {
        armed = false;
        throw new Error('simulated crash');
      }
    },
  };
  let publisher = await open(ws, store, { hooks, data: DATA });
  committed(await publisher.init({}));
  const before = await live(store);
  await audioPage(ws, 'a', ['a1']);
  armed = true;
  await publisher.publish({ pages: ['a'], requestedBy: 'test' }).catch(() => null);
  assert.equal((await live(store)).ref.site_release, before.ref.site_release, 'live is unchanged');
  const pending = store
    .keys()
    .filter((key) => key.startsWith('site-releases/'))
    .map((key) => key.slice(14, -5));
  const prepared = pending.find((id) => id !== before.ref.site_release && id !== before.sr.parent);
  const preparedSr = await readJson(store, `site-releases/${prepared}.json`);
  assert.ok(preparedSr.eligibility.root, 'the prepared release names its root, which nothing committed names');
  publisher.close();
  publisher = await open(ws, store, { data: DATA, dbPath: dbIn(ws) });
  await publisher.recover();
  const after = await liveHead(store, 'recovered');
  assert.equal((await live(store)).ref.site_release, prepared, 'the identical release');
  assert.equal(after.eligibility.root, preparedSr.eligibility.root);
  publisher.close();
});

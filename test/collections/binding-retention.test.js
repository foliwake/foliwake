// The retention scan of bindings over a site's channels (src/publish/binding-retention.ts): an open migration keeps
// the reviewed preview it commits from, also after another preview has replaced it and while its outcome is
// unknown; a target the operation never wrote is no root; a missing referenced record or a cycle in the history
// fails the scan instead of answering in part.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { putRecordAt } from '@foliwake/versioned-repository/foliwake-records';

import { folderReading } from '../../dist/collections/reading.js';
import { RetentionIncomplete, retainedBindingRoots } from '../../dist/publish/binding-retention.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from '../integration/helpers.js';

const T = { timeout: 120_000 };
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
const SR = (c) => `sr_${c.repeat(32)}`;

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', public: true },
  ],
  display: { label: 'title' },
};
const COLLECTION = {
  schema: 'foliwake-collection/1',
  model: 'event',
  from: { path: 'data/events.json' },
  rows: { acknowledge: 'every row of events is public' },
};
const page = (id, body) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n\n${body}\n`;

async function previewedSite(store) {
  const workspace = await createWorkspace();
  await mkdir(workspace.file('models'));
  await mkdir(workspace.file('collections'));
  await mkdir(workspace.file('content/data'), { recursive: true });
  await workspace.write('models/event.json', JSON.stringify(MODEL));
  await workspace.write('collections/events.json', JSON.stringify(COLLECTION));
  await workspace.write('content/data/events.json', JSON.stringify([{ id: 'qld-1859', title: 'Queensland' }]));
  await workspace.write('content/history.md', page('history', 'In `events:qld-1859` it began.'));
  await workspace.commit('site');
  const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
  const collections = folderReading(workspace.file('content'));
  const publisher = await createPublisher({
    store,
    dbPath,
    cwd: workspace.cwd,
    site: 'test',
    settleDelayMs: 5,
    collections,
  });
  done(await publisher.init({ requestedBy: 'test' }));
  return { workspace, publisher };
}

async function json(store, key) {
  const object = await store.get(key);
  return JSON.parse(object.body.toString('utf8'));
}

async function boundPreview(store) {
  const { site_release: sr } = await json(store, 'refs/preview.json');
  const release = await json(store, `preview/site-releases/${sr}.json`);
  const cr = await json(store, `preview/content-releases/${release.content_release}.json`);
  return { sr, binding: Object.values(cr.entries).find((e) => e.page_id === 'history').metadata.entities };
}

test('an open migration keeps the preview it commits from after the preview advanced', T, async () => {
  const store = createMemoryStore();
  const { workspace, publisher } = await previewedSite(store);
  try {
    done(await publisher.preview({ requestedBy: 'test' }));
    const reviewed = await boundPreview(store);
    await workspace.write('content/data/events.json', JSON.stringify([{ id: 'qld-1859', title: 'Queensland, later' }]));
    done(await publisher.preview({ requestedBy: 'test' }));
    assert.notEqual((await boundPreview(store)).binding.versions.events, reviewed.binding.versions.events);
    const unknown = {
      kind: 'site_migration',
      channel: 'live',
      state: 'commit_unknown',
      migration: { preview: reviewed.sr, live_site_release: SR('1') },
      target: { site_release: SR('2'), content_release: 'cr_x', code_release: 'cd_x', generation: 3 },
    };
    // Its outcome is unknown, so its target was written: a live release of no bound page.
    await putRecordAt(store, `site-releases/${SR('2')}.json`, { schema: 'site-release/1', content_release: 'cr_x' });
    await putRecordAt(store, 'content-releases/cr_x.json', { entries: {} });
    const without = await retainedBindingRoots(store, []);
    const version = `collections/v1/versions/${reviewed.binding.versions.events}.json`;
    assert.equal(without.keys.has(version), false, 'the replaced preview alone is not retained');
    const roots = await retainedBindingRoots(store, [unknown]);
    assert.ok(roots.keys.has(version), 'the version of the reviewed preview');
    assert.ok(roots.keys.has(`bindings/v1/entities/uses/${reviewed.binding.uses.slice('sha256:'.length)}.json`));
    assert.ok(roots.keys.has(`bindings/v1/evidence/${reviewed.sr}.json`));
  } finally {
    publisher.close();
    await workspace.remove();
  }
});

test('a missing referenced record or a cycle in the history fails the scan', T, async () => {
  const store = createMemoryStore();
  const release = (parent, content) => ({ schema: 'site-release/1', content_release: content, parent });
  await putRecordAt(store, 'refs/live.json', { site_release: SR('a') });
  await putRecordAt(store, `site-releases/${SR('a')}.json`, release(SR('b'), 'cr_a'));
  await putRecordAt(store, 'content-releases/cr_a.json', { entries: {} });
  await assert.rejects(retainedBindingRoots(store, []), RetentionIncomplete, 'the parent is missing');
  await putRecordAt(store, `site-releases/${SR('b')}.json`, release(SR('a'), 'cr_a'));
  await assert.rejects(retainedBindingRoots(store, []), /cycle/);
  const other = createMemoryStore();
  await putRecordAt(other, 'refs/live.json', { site_release: SR('c') });
  await putRecordAt(other, `site-releases/${SR('c')}.json`, release(null, 'cr_missing'));
  await assert.rejects(retainedBindingRoots(other, []), /content-releases\/cr_missing\.json/);
  await putRecordAt(other, 'content-releases/cr_missing.json', { entries: {} });
  const target = { site_release: SR('d'), content_release: 'cr_d' };
  const unwritten = { kind: 'content_publish', channel: 'live', state: 'requested', target, snapshot: [] };
  assert.equal((await retainedBindingRoots(other, [unwritten])).keys.size, 0, 'a target still to be written');
  for (const state of ['prepared', 'commit_pending', 'commit_unknown']) {
    const missing = { ...unwritten, state };
    await assert.rejects(retainedBindingRoots(other, [missing]), RetentionIncomplete, `a missing target in ${state}`);
  }
  const migration = { kind: 'site_migration', channel: 'live', migration: { preview: SR('e') } };
  await assert.rejects(retainedBindingRoots(other, [migration]), RetentionIncomplete, 'its reviewed preview is gone');
});

test(
  'an in-flight preview whose site release is not written yet: its written content release is walked',
  T,
  async () => {
    const store = createMemoryStore();
    const uses = `sha256:${'7'.repeat(64)}`;
    const kept = { page_id: 'kept', metadata: { entities: { versions: {}, uses } } };
    await putRecordAt(store, 'preview/content-releases/cr_p.json', { entries: { '/kept': kept } });
    const target = { site_release: SR('f'), content_release: 'cr_p' };
    const inFlight = { kind: 'preview', channel: 'preview', state: 'requested', target, snapshot: [] };
    const roots = await retainedBindingRoots(store, [inFlight]);
    assert.ok(roots.keys.has(`bindings/v1/entities/uses/${'7'.repeat(64)}.json`), 'a kept entry of the target');
  },
);

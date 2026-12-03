// Immutable-revision semantics with the engine acquisition: one commit per
// session; a branch that moves (or is force-moved) after the pin never
// changes what the session returns; the next session (the next sync) sees
// the new commit; rename keeps the native ID; delete is an explicit missing.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PNG, makeOp, open, page, readMedia, readPage, scanAll } from './helpers.js';

const GH = { repository: 'https://github.com/acme/content', branch: 'main' };
const text = (bytes) => Buffer.from(bytes).toString('utf8');
const OTHER_PNG = Buffer.concat([PNG, Buffer.from('second version')]);

test('the branch moves after the pin: discovery, pages and media stay on the pinned commit; a new session sees the new one', async () => {
  const first = { 'a.md': page('a1', 'Old title', '![i](i.png)'), 'i.png': PNG };
  const { session, repo } = await open(first, GH);
  const handle = await session.beginScan({ kind: 'all' }, makeOp());
  const moved = { 'a.md': page('a1', 'New title', '![i](i.png)'), 'i.png': OTHER_PNG, 'b.md': page('b1', 'Added') };
  const after = repo.commit(moved);
  assert.notEqual(after, handle.revision);
  const items = (await session.listItems(handle.scanId, null, makeOp())).items;
  assert.deepEqual(items.map((i) => [i.nativeId, i.revision]), [['a1', handle.revision]]);
  const a = await readPage(session, handle, items[0]);
  assert.match(text(a.markdown), /Old title/);
  const media = await readMedia(session, handle, 'a1', 'i.png');
  assert.ok(media.kind === 'ready' && Buffer.from(media.bytes).equals(PNG), 'media from the pinned commit, not the moved branch');
  // A second scan of the same session: still the pinned commit (one commit per session).
  const again = await scanAll(session);
  assert.equal(again.handle.revision, handle.revision);
  assert.deepEqual(again.items.map((i) => i.nativeId), ['a1']);
  // The next sync is a new session: it resolves the branch again.
  const next = await open(moved, GH);
  const scan = await scanAll(next.session);
  assert.notEqual(scan.handle.revision, handle.revision);
  assert.deepEqual(scan.items.map((i) => i.nativeId).sort(), ['a1', 'b1']);
  assert.match(text((await readPage(next.session, scan.handle, scan.items.find((i) => i.nativeId === 'a1'))).markdown), /New title/);
});

test('rename between syncs keeps the native ID; delete is an explicit missing result', async () => {
  const one = await open({ 'old/name.md': page('stable', 'Stable'), 'gone.md': page('gone', 'Gone') }, GH);
  const first = await scanAll(one.session);
  assert.equal((await readPage(one.session, first.handle, first.items.find((i) => i.nativeId === 'stable'))).document, 'old/name.md');
  const two = await open({ 'new/renamed.md': page('stable', 'Stable') }, GH);
  const second = await scanAll(two.session);
  assert.deepEqual(second.items.map((i) => i.nativeId), ['stable']);
  const stable = await readPage(two.session, second.handle, second.items[0]);
  assert.equal(stable.document, 'new/renamed.md');
  assert.deepEqual(stable.locations, { kind: 'identity', file: 'new/renamed.md' });
  const gone = await readPage(two.session, second.handle, { nativeId: 'gone', revision: second.handle.revision });
  assert.equal(gone.kind, 'missing');
  assert.equal(gone.diagnostic.code, 'SOURCE_ITEM_MISSING');
  assert.equal(gone.diagnostic.severity, 'warning');
});

test('a request for another revision is refused (SOURCE_CHANGED), never answered with the pinned or a newer one', async () => {
  const { session } = await open({ 'a.md': page('a1', 'A') }, GH);
  const { handle, items } = await scanAll(session);
  const wrong = await readPage(session, handle, { ...items[0], revision: 'f'.repeat(40) });
  assert.equal(wrong.kind, 'error');
  assert.equal(wrong.diagnostic.code, 'SOURCE_CHANGED');
});

test('concurrent scans of one session share one pin', async () => {
  const { session } = await open({ 'a.md': page('a1', 'One') }, GH);
  const [s1, s2] = await Promise.all([session.beginScan({ kind: 'all' }, makeOp()), session.beginScan({ kind: 'all' }, makeOp())]);
  assert.notEqual(s1.scanId, s2.scanId);
  assert.equal(s1.revision, s2.revision);
});

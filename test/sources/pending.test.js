import '../isolate-ledger.js';
// Pending edits, the pure comparison (src/sources/pending.ts pendingChanges) and the editor-name
// cleaning of item descriptors (src/sources/validate.ts).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { pendingChanges } from '../../dist/sources/pending.js';
import { MAX_EDITOR_NAME, editorName, validateItemBatch } from '../../dist/sources/validate.js';
import { cliModule } from '../helpers/cli-package.js';

const item = (native_id, extra = {}) => ({ native_id, page_id: `p-${native_id}`, path: `/x/${native_id}`, document: `${native_id}.md`, revision: `md5:${native_id}`, ...extra });

describe('pendingChanges', () => {
  const base = { items: [item('a'), item('b'), item('c'), item('d', { revision: null }), item('e'), item('g')], fingerprints: { a: 'fp-a', b: 'fp-b', e: 'fp-e' } };

  test('fingerprint, then revision, else unknown; new and removed; latest edit first', () => {
    const listed = [
      { nativeId: 'a', revision: 'md5:a', path: 'a.md', fingerprint: 'fp-a' }, // unchanged by fingerprint
      { nativeId: 'b', revision: 'md5:b', path: 'b.md', fingerprint: 'fp-b2', modifiedAt: '2026-11-16T10:00:00Z', modifiedBy: { name: 'Anna' } }, // changed by fingerprint (revision equal)
      { nativeId: 'c', revision: 'md5:c2', path: 'c.md' }, // changed by revision (no fingerprints): Google-native version
      { nativeId: 'd', revision: null, path: 'd.md' }, // unknown: neither
      { nativeId: 'e', revision: 'md5:e', path: 'moved/e.md', fingerprint: 'fp-e' }, // moved: changed
      { nativeId: 'f', revision: 'md5:f', path: 'f.md', modifiedAt: '2026-11-16T11:00:00Z' }, // new
      // g is no longer listed: removed
    ];
    const { counts, changes } = pendingChanges(listed, base);
    assert.deepEqual(counts, { changed: 3, new: 1, removed: 1, unknown: 1 });
    assert.deepEqual(new Map(changes.map((c) => [c.nativeId, c.kind])), new Map([['f', 'new'], ['b', 'changed'], ['c', 'changed'], ['d', 'unknown'], ['e', 'changed'], ['g', 'removed']]));
    assert.equal(changes[0].nativeId, 'f', 'latest edit first');
    assert.equal(changes[1].nativeId, 'b');
    const b = changes.find((c) => c.nativeId === 'b');
    assert.deepEqual(b, { nativeId: 'b', pageId: 'p-b', path: 'b.md', kind: 'changed', modifiedAt: '2026-11-16T10:00:00Z', modifiedBy: { name: 'Anna' } });
    assert.equal(changes.find((c) => c.nativeId === 'f').pageId, null, 'a new item has no page yet');
    assert.deepEqual(changes.find((c) => c.nativeId === 'g'), { nativeId: 'g', pageId: 'p-g', path: 'g.md', kind: 'removed', modifiedAt: null, modifiedBy: null });
    assert.equal(changes.find((c) => c.nativeId === 'e').kind, 'changed');
  });

  test('a fingerprint the base did not record falls back to the revision', () => {
    const { counts } = pendingChanges([{ nativeId: 'c', revision: 'md5:c', path: 'c.md', fingerprint: 'fp-new' }], { items: [item('c')], fingerprints: {} });
    assert.deepEqual(counts, { changed: 0, new: 0, removed: 0, unknown: 0 });
  });

  const pinnedItems = ['a', 'b', 'c'].map((id) => item(id, { revision: 'c1' }));
  const kindsOf = (listed, base) => Object.fromEntries(pendingChanges(listed, base).changes.map((c) => [c.nativeId, c.kind]));

  test('a pinned revision (a commit) says nothing about one item: another one is unknown, never changed', () => {
    const base = { items: pinnedItems, fingerprints: null, edits: { a: 'fp-a', b: 'fp-b' }, consistency: 'immutable-revision' };
    const at = (revision) => ['a', 'b2', 'c'].map((fp) => ({ nativeId: fp[0], revision, path: `${fp[0]}.md`, editFingerprint: `fp-${fp}` }));
    assert.deepEqual(kindsOf(at('c2'), base), { b: 'changed', c: 'unknown' }, 'no fingerprint of c was recorded');
    assert.deepEqual(kindsOf(at('c1'), base), { b: 'changed' }, 'the same commit: the same page');
  });

  test('an input outside the revision that no fingerprint covers: an equal revision proves nothing', () => {
    const listed = [
      { nativeId: 'a', revision: 'c1', path: 'a.md', fingerprint: null }, // was covered, is not any more
      { nativeId: 'b', revision: 'c1', path: 'b.md', fingerprint: 'fp-b' }, // is covered, was not
      { nativeId: 'c', revision: 'c1', path: 'c.md', fingerprint: 'fp-c' },
    ];
    const base = { items: pinnedItems, fingerprints: { a: 'fp-a', c: 'fp-c' }, consistency: 'immutable-revision' };
    assert.deepEqual(kindsOf(listed, base), { a: 'unknown', b: 'unknown' });
    const observed = { items: [item('a')], fingerprints: {}, consistency: 'observed-current' };
    assert.deepEqual(kindsOf([{ nativeId: 'a', revision: 'md5:a', path: 'a.md', fingerprint: null }], observed), { a: 'unknown' });
  });

  test('a snapshot of another making: every item it holds is unknown, whatever its fingerprint', () => {
    const listed = ['a', 'b', 'x'].map((id) => ({ nativeId: id, revision: 'c1', path: `${id}.md`, editFingerprint: `fp-${id}` }));
    const base = { items: pinnedItems, fingerprints: null, edits: { a: 'fp-a', b: 'fp-b' }, consistency: 'immutable-revision', other: true };
    assert.deepEqual(kindsOf(listed, base), { a: 'unknown', b: 'unknown', c: 'removed', x: 'new' });
  });

  test('nothing selected yet: every listed item is new', () => {
    const { counts, changes } = pendingChanges([{ nativeId: 'x', revision: null, path: 'x.md' }], null);
    assert.deepEqual(counts, { changed: 0, new: 1, removed: 0, unknown: 0 });
    assert.equal(changes[0].path, 'x.md');
  });
});

describe('editor names (display only)', () => {
  test('plain text, control and bidi characters removed, at most 80 characters', () => {
    assert.equal(editorName('  Anna\u0000‮  Karenina\n'), 'Anna Karenina');
    assert.equal(editorName('\u0007​ '), null);
    const long = editorName('x'.repeat(500));
    assert.equal([...long].length, MAX_EDITOR_NAME);
    assert.ok(long.endsWith('…'));
  });

  test('listItems: an unusable modifiedAt or modifiedBy is dropped, never a refused batch; no other field passes', () => {
    const checked = validateItemBatch({ items: [
      { nativeId: 'a', revision: null, modifiedAt: 'yesterday', modifiedBy: { name: '\u0000' } },
      { nativeId: 'b', revision: null, modifiedAt: '2026-11-16T14:21:00.000Z', modifiedBy: { name: 'Anna', emailAddress: 'a@example.invalid' } },
    ], next: null, complete: true });
    assert.equal(checked.ok, true);
    assert.deepEqual(checked.value.items[0], { nativeId: 'a', revision: null });
    assert.deepEqual(checked.value.items[1], { nativeId: 'b', revision: null, modifiedAt: '2026-11-16T14:21:00.000Z', modifiedBy: { name: 'Anna' } });
  });
});

describe('foliwake source pending: lines', async () => {
  const { pendingLines } = await cliModule('render/pending.js');
  test('counts, files with time and editor, and the states that were not checked', () => {
    const base = { checkedAt: 'now', retryAfterMs: null, counts: { changed: 0, new: 0, removed: 0, unknown: 0 }, changes: [] };
    const lines = pendingLines({ site: 'gadget', checkedAt: 'now', sources: [
      { ...base, source: 'lessons', status: 'ok', code: null, reason: null, counts: { changed: 1, new: 1, removed: 0, unknown: 0 }, changes: [
        { nativeId: 'n', pageId: null, path: 'b.md', kind: 'new', modifiedAt: '2026-11-16T14:25:00Z', modifiedBy: { name: 'Boris' } },
        { nativeId: 'a', pageId: 'p-a', path: 'a.md', kind: 'changed', modifiedAt: null, modifiedBy: null },
      ] },
      { ...base, source: 'cms', status: 'busy', code: 'SOURCE_SYNC_BUSY', reason: 'a sync of this source is running' },
      { ...base, source: 'docs', status: 'unavailable', code: 'SOURCE_RATE_LIMITED', reason: 'slow down', retryAfterMs: 30_000 },
      { ...base, source: 'local', status: 'unsupported', code: 'WORKING_FOLDER', reason: 'a local folder is read when the preview is prepared' },
    ] });
    const text = lines.join('\n');
    assert.match(text, /lessons: 1 changed · 1 new since the selected snapshot/);
    assert.match(text, /new +b\.md {2}2026-11-16T14:25:00Z · Boris/);
    assert.match(text, /changed +a\.md \(page p-a\)/);
    assert.match(text, /cms: a sync is running now/);
    assert.match(text, /docs: the check failed \(SOURCE_RATE_LIMITED\): slow down — retry in 30 s/);
    assert.match(text, /local: pending edits cannot be checked \(WORKING_FOLDER\)/);
  });
});

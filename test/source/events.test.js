// File source: watch events → added/changed/renamed/removed/unstable.

import assert from 'node:assert/strict';
import { appendFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { DEBOUNCE, digest, hasEvent, makeSite, page, put, quiet, sourceFor } from './helpers.js';

async function started(files) {
  const site = await makeSite(files);
  const harness = sourceFor(site);
  await harness.source.start();
  return { site, ...harness };
}

test('edit → one changed event, new digest, generation +1', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a'), 'b.md': page('b') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const from = rec.batches.length;
  const edited = page('a', { title: 'Edited' });
  await put(site.contentRoot, 'a.md', edited);
  watch.emit('a.md', 'change');
  const batch = await rec.waitFor(hasEvent('changed'), { from });
  assert.deepEqual(batch, { generation: 2, events: [{ type: 'changed', id: 'a', file: 'content/a.md' }] });
  assert.equal(source.index().pages.get('a').sourceDigest, digest(edited));
  assert.equal(source.index().pages.get('a').title, 'Edited');
  await quiet();
  assert.equal(rec.batches.length, from + 1);
});

test('new file → added', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const from = rec.batches.length;
  await put(site.contentRoot, 'deep/er/new.md', page('new'));
  watch.emit(path.join('deep', 'er', 'new.md'));
  const batch = await rec.waitFor(hasEvent('added'), { from });
  assert.deepEqual(batch.events, [{ type: 'added', id: 'new', file: 'content/deep/er/new.md' }]);
  assert.equal(source.index().pages.get('new').file, 'content/deep/er/new.md');
});

test('delete → removed only (no other events)', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a'), 'b.md': page('b') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const from = rec.batches.length;
  await unlink(path.join(site.contentRoot, 'b.md'));
  watch.emit('b.md');
  const batch = await rec.waitFor(hasEvent('removed'), { from });
  assert.deepEqual(batch, { generation: 2, events: [{ type: 'removed', id: 'b', file: 'content/b.md' }] });
  assert.equal(source.index().pages.has('b'), false);
  assert.equal(source.index().files.has('content/b.md'), false);
  await quiet();
  assert.deepEqual(rec.events().slice(-1), [{ type: 'removed', id: 'b', file: 'content/b.md' }]);
  assert.equal(rec.batches.length, from + 1);
});

test('rename with the same id → one renamed event (watch events within one debounce window)', async (t) => {
  const { site, source, rec, watch } = await started({ 'help.md': page('help', { pagePath: '/help' }) });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const before = source.index().pages.get('help');
  const from = rec.batches.length;
  await rename(path.join(site.contentRoot, 'help.md'), path.join(site.contentRoot, 'faq.md'));
  watch.emit('help.md');
  watch.emit('faq.md');
  const batch = await rec.waitFor(hasEvent('renamed'), { from });
  assert.deepEqual(batch.events, [{ type: 'renamed', id: 'help', file: 'content/faq.md', previousFile: 'content/help.md' }]);
  const after = source.index().pages.get('help');
  assert.equal(after.file, 'content/faq.md');
  assert.equal(after.path, '/help');
  assert.equal(after.sourceDigest, before.sourceDigest);
  assert.equal(rec.events().filter((e) => e.type === 'removed' || (e.type === 'added' && e.file === 'content/faq.md')).length, 0);
});

test('rename reported only for the old name still yields renamed (tree re-listed per batch)', async (t) => {
  const { site, source, rec, watch } = await started({ 'help.md': page('help') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const from = rec.batches.length;
  await rename(path.join(site.contentRoot, 'help.md'), path.join(site.contentRoot, 'sub-faq.md'));
  watch.emit('help.md');
  const batch = await rec.waitFor(hasEvent('renamed'), { from });
  assert.deepEqual(batch.events, [{ type: 'renamed', id: 'help', file: 'content/sub-faq.md', previousFile: 'content/help.md' }]);
});

test('rename missed by the watcher is detected by a rescan as renamed', async (t) => {
  const { site, source, rec, watch } = await started({ 'help.md': page('help') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  watch.drop = true;
  await rename(path.join(site.contentRoot, 'help.md'), path.join(site.contentRoot, 'faq.md'));
  watch.emit('help.md');
  watch.emit('faq.md');
  await quiet();
  assert.equal(source.index().pages.get('help').file, 'content/help.md', 'nothing seen yet');
  const from = rec.batches.length;
  await source.rescan();
  assert.deepEqual(rec.batches.slice(from), [
    { generation: 2, events: [{ type: 'renamed', id: 'help', file: 'content/faq.md', previousFile: 'content/help.md' }] },
  ]);
});

test('missed edit, add and delete are all recovered by rescan()', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a'), 'b.md': page('b') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  watch.drop = true;
  await put(site.contentRoot, 'a.md', page('a', { title: 'Changed' }));
  await unlink(path.join(site.contentRoot, 'b.md'));
  await put(site.contentRoot, 'c.md', page('c'));
  const from = rec.batches.length;
  const index = await source.rescan();
  assert.deepEqual(rec.batches.slice(from), [
    {
      generation: 2,
      events: [
        { type: 'removed', id: 'b', file: 'content/b.md' },
        { type: 'changed', id: 'a', file: 'content/a.md' },
        { type: 'added', id: 'c', file: 'content/c.md' },
      ],
    },
  ]);
  assert.deepEqual([...index.pages.keys()].sort(), ['a', 'c']);
});

test('atomic save (temp file + rename over) → single changed event with the final content', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const from = rec.batches.length;
  const final = page('a', { title: 'Atomic' });
  const temp = path.join(site.contentRoot, '.a.md.sb-1234');
  await writeFile(temp, final.slice(0, 10));
  watch.emit('.a.md.sb-1234', 'change');
  await appendFile(temp, final.slice(10));
  watch.emit('.a.md.sb-1234', 'change');
  await rename(temp, path.join(site.contentRoot, 'a.md'));
  watch.emit('.a.md.sb-1234');
  watch.emit('a.md');
  watch.emit('a.md', 'change');
  await rec.waitFor(hasEvent('changed'), { from });
  await quiet();
  assert.deepEqual(rec.batches.slice(from), [{ generation: 2, events: [{ type: 'changed', id: 'a', file: 'content/a.md' }] }]);
  assert.equal(source.index().pages.get('a').sourceDigest, digest(final));
  assert.equal(source.index().files.size, 1);
});

test('continuous partial writes are coalesced: one changed event with the final content', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const original = source.index().pages.get('a').sourceDigest;
  const final = page('a', { title: 'Written slowly', body: `# Slow\n\n${'word '.repeat(40)}\n` });
  const target = path.join(site.contentRoot, 'a.md');
  const from = rec.batches.length;

  // Write the file in chunks, one chunk every DEBOUNCE/4 ms, so that two reads
  // separated by DEBOUNCE always see different bytes until the last chunk.
  const chunks = 12;
  const size = Math.ceil(final.length / chunks);
  await writeFile(target, final.slice(0, size));
  watch.emit('a.md', 'change');
  for (let i = 1; i < chunks; i++) {
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE / 4));
    await appendFile(target, final.slice(i * size, (i + 1) * size));
    watch.emit('a.md', 'change');
  }
  await rec.waitFor((b) => b.events.some((e) => e.type === 'changed'), { from, label: 'final changed' });
  await quiet();

  const events = rec.batches.slice(from).flatMap((b) => b.events);
  assert.equal(events.filter((e) => e.type === 'changed').length, 1, JSON.stringify(events));
  assert.equal(source.index().pages.get('a').sourceDigest, digest(final));
  // Every generation seen corresponds to either the original or the final bytes.
  assert.equal(source.index().generation, 2);
  assert.notEqual(original, digest(final));
});

test('write between the two stability reads → unstable, retried, never indexes the half state', async (t) => {
  const slow = 150; // wide margins: the second chunk lands mid-way between the two reads
  const site = await makeSite({ 'a.md': page('a') });
  t.after(site.cleanup);
  const { source, rec, watch } = sourceFor(site, { debounceMs: slow });
  t.after(() => source.stop());
  await source.start();
  watch.drop = true;
  const original = source.index().pages.get('a').sourceDigest;
  const final = page('a', { title: 'Second half arrives late' });
  const half = final.slice(0, Math.floor(final.length / 2));
  const target = path.join(site.contentRoot, 'a.md');
  const from = rec.batches.length;

  await writeFile(target, half);
  const scan = source.rescan(); // first read sees the half
  await new Promise((resolve) => setTimeout(resolve, slow / 2));
  await appendFile(target, final.slice(half.length)); // second read sees the whole
  const index = await scan;
  assert.equal(index.pages.get('a').sourceDigest, original, 'nothing accepted from an unstable file');
  assert.deepEqual(rec.batches.slice(from), [{ generation: 1, events: [{ type: 'unstable', id: 'a', file: 'content/a.md' }] }]);

  // The bounded-backoff retry accepts the settled bytes.
  const batch = await rec.waitFor(hasEvent('changed'), { from });
  assert.deepEqual(batch, { generation: 2, events: [{ type: 'changed', id: 'a', file: 'content/a.md' }] });
  assert.equal(source.index().pages.get('a').sourceDigest, digest(final));
  assert.ok(!rec.batches.some((b) => b.generation === 2 && b !== batch && b.events.length));
  assert.equal(digest(half) !== digest(final), true);
});

test('new file appearing half-written is not indexed until complete', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const final = page('slow', { body: `# Slow\n\n${'text '.repeat(40)}\n` });
  const target = path.join(site.contentRoot, 'slow.md');
  const from = rec.batches.length;
  const seen = [];
  const timer = setInterval(() => seen.push(source.index().files.get('content/slow.md')?.sourceDigest), 5);
  t.after(() => clearInterval(timer));
  for (let i = 0; i < 10; i++) {
    await appendFile(target, final.slice(i * Math.ceil(final.length / 10), (i + 1) * Math.ceil(final.length / 10)));
    watch.emit('slow.md');
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE / 4));
  }
  await rec.waitFor(hasEvent('added', 'content/slow.md'), { from });
  clearInterval(timer);
  for (const value of seen) assert.ok(value === undefined || value === digest(final), `half state indexed: ${value}`);
  assert.equal(rec.events().filter((e) => e.type === 'added' && e.file === 'content/slow.md').length, 1);
  assert.equal(source.index().pages.get('slow').sourceDigest, digest(final));
});

test('duplicate events are idempotent', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  for (let i = 0; i < 5; i++) watch.emit('a.md', i % 2 ? 'change' : 'rename');
  await quiet();
  assert.equal(rec.batches.length, 1, 'events for an unchanged file emit nothing');

  const from = rec.batches.length;
  await put(site.contentRoot, 'a.md', page('a', { title: 'Once' }));
  for (let i = 0; i < 5; i++) watch.emit('a.md', 'change');
  await rec.waitFor(hasEvent('changed'), { from });
  // A late duplicate after the batch settled changes nothing either.
  watch.emit('a.md', 'change');
  await quiet();
  await source.rescan();
  assert.deepEqual(rec.batches.slice(from), [{ generation: 2, events: [{ type: 'changed', id: 'a', file: 'content/a.md' }] }]);
});

test('changing the id inside a file → changed with previousId', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const from = rec.batches.length;
  await put(site.contentRoot, 'a.md', page('renamed-id', { pagePath: '/a' }));
  watch.emit('a.md', 'change');
  const batch = await rec.waitFor(hasEvent('changed'), { from });
  assert.deepEqual(batch.events, [{ type: 'changed', id: 'renamed-id', file: 'content/a.md', previousId: 'a' }]);
  assert.deepEqual([...source.index().pages.keys()], ['renamed-id']);
});

test('directory removed with an event only for the directory → removed for each page', async (t) => {
  const { site, source, rec, watch } = await started({ 'a.md': page('a'), 'dir/b.md': page('b'), 'dir/c.md': page('c') });
  t.after(site.cleanup);
  t.after(() => source.stop());
  const from = rec.batches.length;
  await rm(path.join(site.contentRoot, 'dir'), { recursive: true });
  watch.emit('dir');
  const batch = await rec.waitFor(hasEvent('removed'), { from });
  assert.deepEqual(batch.events, [
    { type: 'removed', id: 'b', file: 'content/dir/b.md' },
    { type: 'removed', id: 'c', file: 'content/dir/c.md' },
  ]);
});

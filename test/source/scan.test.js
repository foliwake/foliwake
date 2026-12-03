// File source: scans, index shape, validation, collisions, ignored files.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContentSource, isPageCandidate } from '../../dist/source/index.js';
import { DEBOUNCE, digest, fakeWatch, handleCounts, makeSite, page, put, quiet, sourceFor } from './helpers.js';

test('initial scan indexes every page with digest, status and diagnostics', async (t) => {
  const help = page('help', { pagePath: '/help' });
  const broken = '---\nid: broken\npath: /broken\n---\n\n# Broken\n';
  const site = await makeSite({ 'help.md': help, 'docs/guide.md': page('guide'), 'broken.md': broken, 'noid.md': '# Just text\n' });
  t.after(site.cleanup);
  const { source, rec } = sourceFor(site);
  t.after(() => source.stop());

  await source.start();
  const index = source.index();
  assert.equal(index.generation, 1);
  assert.deepEqual([...index.pages.keys()].sort(), ['broken', 'guide', 'help']);
  assert.deepEqual(index.pages.get('help'), {
    id: 'help',
    path: '/help',
    title: 'Title help',
    file: 'content/help.md',
    sourceDigest: digest(help),
    status: 'ok',
    diagnostics: [],
  });
  assert.equal(index.pages.get('guide').file, 'content/docs/guide.md');

  // A page with errors stays in the index with status 'error'.
  const brokenState = index.pages.get('broken');
  assert.equal(brokenState.status, 'error');
  assert.ok(brokenState.diagnostics.some((d) => d.code === 'CONTENT_FRONT_MATTER_FIELD_MISSING' && d.file === 'content/broken.md'));

  // No usable id: tracked as a file only.
  const noId = index.files.get('content/noid.md');
  assert.equal(noId.id, null);
  assert.equal(noId.status, 'error');
  assert.ok(noId.diagnostics.some((d) => d.code === 'CONTENT_FRONT_MATTER_MISSING'));
  assert.equal(index.files.size, 4);
  assert.deepEqual(index.collisions, []);

  assert.equal(rec.batches.length, 1);
  assert.deepEqual(rec.batches[0], {
    generation: 1,
    events: [
      { type: 'added', id: 'broken', file: 'content/broken.md' },
      { type: 'added', id: 'guide', file: 'content/docs/guide.md' },
      { type: 'added', id: 'help', file: 'content/help.md' },
      { type: 'added', id: null, file: 'content/noid.md' },
    ],
  });
});

test('empty content root: generation stays 0 and nothing is emitted', async (t) => {
  const site = await makeSite();
  t.after(site.cleanup);
  const { source, rec } = sourceFor(site);
  t.after(() => source.stop());
  await source.start();
  assert.equal(source.index().generation, 0);
  assert.equal(source.index().pages.size, 0);
  assert.equal(rec.batches.length, 0);
});

test('rescan that finds no difference emits nothing and keeps the generation', async (t) => {
  const site = await makeSite({ 'a.md': page('a'), 'b.md': page('b') });
  t.after(site.cleanup);
  const { source, rec } = sourceFor(site);
  t.after(() => source.stop());
  await source.start();
  const before = source.index();
  const again = await source.rescan();
  await source.rescan();
  assert.equal(again.generation, before.generation);
  assert.equal(source.index().generation, 1);
  assert.equal(rec.batches.length, 1);
  assert.deepEqual(again.pages.get('a'), before.pages.get('a'));
});

test('rescan() without start() is a one-shot scan that leaves no handles', async (t) => {
  const site = await makeSite({ 'a.md': page('a'), 'b.md': page('b', { pagePath: '/a' }) });
  t.after(site.cleanup);
  const watch = fakeWatch();
  const baseline = handleCounts();
  const source = createContentSource({ cwd: site.cwd, contentRoot: site.contentRoot, debounceMs: DEBOUNCE, watch });
  const index = await source.rescan();
  assert.equal(index.generation, 1);
  assert.deepEqual([...index.pages.keys()].sort(), ['a', 'b']);
  assert.ok(index.pages.get('a').diagnostics.some((d) => d.code === 'CONTENT_PATH_DUPLICATE'));
  assert.equal(watch.watchers.length, 0, 'no watcher is armed by a one-shot rescan');
  assert.deepEqual(handleCounts(), baseline, 'no timers or watchers left behind');
  await source.stop();
  await source.stop();
  assert.deepEqual(handleCounts(), baseline);
});

test('rescanIntervalMs: 0 disables periodic rescans (no timer stays armed)', async (t) => {
  const site = await makeSite({ 'a.md': page('a') });
  t.after(site.cleanup);
  const baseline = handleCounts();
  const { source, rec } = sourceFor(site, { rescanIntervalMs: 0 });
  t.after(() => source.stop());
  await source.start();
  assert.equal(handleCounts().Timeout ?? 0, baseline.Timeout ?? 0, 'no periodic timer');
  await put(site.contentRoot, 'a.md', page('a', { title: 'Edited' }));
  await quiet(DEBOUNCE * 5);
  assert.equal(rec.batches.length, 1, 'without events or rescans the edit is not seen');
  await source.rescan();
  assert.equal(source.index().pages.get('a').title, 'Edited');
});

test('periodic rescans pick up changes no watcher reported', async (t) => {
  const site = await makeSite({ 'a.md': page('a') });
  t.after(site.cleanup);
  const { source, rec } = sourceFor(site, { rescanIntervalMs: 60 });
  t.after(() => source.stop());
  await source.start();
  const from = rec.batches.length;
  await put(site.contentRoot, 'a.md', page('a', { title: 'Seen by rescan' }));
  const batch = await rec.waitFor((b) => b.events.some((e) => e.type === 'changed'), { from });
  assert.deepEqual(batch.events, [{ type: 'changed', id: 'a', file: 'content/a.md' }]);
  assert.equal(source.index().pages.get('a').title, 'Seen by rescan');
});

test('id collision: one collision event listing every file; each file has CONTENT_ID_DUPLICATE', async (t) => {
  const site = await makeSite({ 'one.md': page('same', { pagePath: '/one' }) });
  t.after(site.cleanup);
  const { source, rec, watch } = sourceFor(site);
  t.after(() => source.stop());
  await source.start();
  const from = rec.batches.length;
  await put(site.contentRoot, 'sub/two.md', page('same', { pagePath: '/two' }));
  watch.emit('sub/two.md');
  const batch = await rec.waitFor((b) => b.events.some((e) => e.type === 'collision'), { from });
  assert.deepEqual(batch.events, [
    { type: 'added', id: 'same', file: 'content/sub/two.md' },
    { type: 'collision', id: 'same', file: 'content/one.md', files: ['content/one.md', 'content/sub/two.md'] },
  ]);
  const index = source.index();
  assert.deepEqual(index.collisions, [{ id: 'same', files: ['content/one.md', 'content/sub/two.md'] }]);
  for (const file of ['content/one.md', 'content/sub/two.md']) {
    const state = index.files.get(file);
    assert.equal(state.status, 'error');
    assert.ok(state.diagnostics.some((d) => d.code === 'CONTENT_ID_DUPLICATE' && d.file === file));
  }
  assert.equal(index.pages.get('same').status, 'error');

  // A rescan with the collision unchanged does not repeat the event.
  await source.rescan();
  assert.equal(rec.events().filter((e) => e.type === 'collision').length, 1);

  // Resolving it clears the diagnostics.
  await put(site.contentRoot, 'sub/two.md', page('other', { pagePath: '/two' }));
  await source.rescan();
  assert.deepEqual(source.index().collisions, []);
  assert.equal(source.index().pages.get('same').status, 'ok');
  assert.equal(source.index().pages.get('other').status, 'ok');
});

test('dotfiles, editor temp/backup files and non-Markdown files are ignored', async (t) => {
  const site = await makeSite({ 'a.md': page('a') });
  t.after(site.cleanup);
  const { source, rec, watch } = sourceFor(site);
  t.after(() => source.stop());
  await source.start();
  const ignored = {
    '.hidden.md': page('hidden'),
    'a.md~': page('backup'),
    '.a.md.swp': 'swap',
    'a.md.tmp': page('temp'),
    '#a.md#': page('emacs'),
    'notes.txt': 'text',
    '.git/x.md': page('git'),
    'sub/.cache/y.md': page('cache'),
    'image.png': 'png',
  };
  for (const [name, text] of Object.entries(ignored)) {
    await put(site.contentRoot, name, text);
    watch.emit(name);
  }
  await quiet();
  await source.rescan();
  assert.equal(rec.batches.length, 1);
  assert.deepEqual([...source.index().files.keys()], ['content/a.md']);

  for (const name of Object.keys(ignored)) assert.equal(isPageCandidate(name), false, name);
  assert.equal(isPageCandidate('a.md'), true);
  assert.equal(isPageCandidate('dir/b.md'), true);
});

test('constructor validates its options', () => {
  assert.throws(() => createContentSource({ cwd: 'relative' }), TypeError);
  assert.throws(() => createContentSource({ cwd: '/tmp', contentRoot: 'content' }), TypeError);
  assert.throws(() => createContentSource({ cwd: '/tmp', debounceMs: -1 }), TypeError);
  assert.throws(() => createContentSource({ cwd: '/tmp', rescanIntervalMs: Number.NaN }), TypeError);
});

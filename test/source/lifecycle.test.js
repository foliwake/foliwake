// File source: watcher failures, content root removal, stop(), real fs.watch.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { watch as fsWatch } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createContentSource } from '../../dist/source/index.js';
import { DEBOUNCE, fakeWatch, handleCounts, hasEvent, makeSite, page, put, recorder, sourceFor } from './helpers.js';

const SOURCE_MODULE = fileURLToPath(new URL('../../dist/source/index.js', import.meta.url));

test('content root deleted and recreated: removed, watcher re-armed, added', async (t) => {
  const site = await makeSite({ 'a.md': page('a'), 'b.md': page('b') });
  t.after(site.cleanup);
  const { source, rec, watch } = sourceFor(site);
  t.after(() => source.stop());
  await source.start();
  assert.equal(watch.active().length, 1);

  let from = rec.batches.length;
  await rm(site.contentRoot, { recursive: true });
  watch.emit(null); // what a watcher may report for its own root
  const removed = await rec.waitFor(hasEvent('removed'), { from });
  assert.deepEqual(removed.events, [
    { type: 'removed', id: 'a', file: 'content/a.md' },
    { type: 'removed', id: 'b', file: 'content/b.md' },
  ]);
  assert.equal(watch.active().length, 0, 'watcher on the vanished root is closed');
  assert.equal(source.index().files.size, 0);

  // Rescans while the root is missing do not throw and emit nothing.
  const count = rec.batches.length;
  await source.rescan();
  assert.equal(rec.batches.length, count);

  from = rec.batches.length;
  await mkdir(site.contentRoot);
  await put(site.contentRoot, 'a.md', page('a'));
  watch.emit('a.md'); // reaches the new watcher if it was re-armed before the write
  const added = await rec.waitFor(hasEvent('added'), { from, label: 'added after re-arm' });
  assert.deepEqual(added.events, [{ type: 'added', id: 'a', file: 'content/a.md' }]);
  assert.equal(watch.active().length, 1, 'watcher re-armed on the new root');

  // The new watcher drives updates again.
  from = rec.batches.length;
  await put(site.contentRoot, 'a.md', page('a', { title: 'Again' }));
  watch.emit('a.md', 'change');
  await rec.waitFor(hasEvent('changed'), { from });
});

test('content root replaced (new inode) between batches: watcher re-armed', async (t) => {
  const site = await makeSite({ 'a.md': page('a') });
  t.after(site.cleanup);
  const { source, rec, watch } = sourceFor(site);
  t.after(() => source.stop());
  await source.start();
  const first = watch.active()[0];
  watch.drop = true;
  await rm(site.contentRoot, { recursive: true });
  await mkdir(site.contentRoot);
  await put(site.contentRoot, 'a.md', page('a', { title: 'Replaced' }));
  watch.drop = false;
  const from = rec.batches.length;
  await source.rescan();
  assert.deepEqual(rec.batches.slice(from).flatMap((b) => b.events), [{ type: 'changed', id: 'a', file: 'content/a.md' }]);
  assert.equal(first.closed, true);
  assert.equal(watch.active().length, 1);
  assert.notEqual(watch.active()[0], first);
});

test('watcher error does not crash: falls back to a rescan and re-arms', async (t) => {
  const site = await makeSite({ 'a.md': page('a') });
  t.after(site.cleanup);
  const errors = [];
  const { source, rec, watch } = sourceFor(site, { onError: (error) => errors.push(error) });
  t.after(() => source.stop());
  await source.start();
  const first = watch.active()[0];

  let from = rec.batches.length;
  await put(site.contentRoot, 'a.md', page('a', { title: 'During outage' }));
  first.emit('error', Object.assign(new Error('watch failed'), { code: 'EMFILE' }));
  await rec.waitFor(hasEvent('changed'), { from, label: 'fallback rescan' });
  assert.equal(first.closed, true);
  assert.ok(errors.some((error) => /falling back to rescans/.test(error.message)));

  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const poll = () => (watch.active().length === 1 ? resolve() : Date.now() > deadline ? reject(new Error('not re-armed')) : setTimeout(poll, 5));
    poll();
  });
  from = rec.batches.length;
  await put(site.contentRoot, 'b.md', page('b'));
  watch.emit('b.md');
  await rec.waitFor(hasEvent('added', 'content/b.md'), { from });
});

test('watch factory that throws: start still scans, watcher is retried', async (t) => {
  const site = await makeSite({ 'a.md': page('a') });
  t.after(site.cleanup);
  const inner = fakeWatch();
  let failures = 2;
  const watch = (...args) => {
    if (failures-- > 0) throw Object.assign(new Error('no watch'), { code: 'EMFILE' });
    return inner(...args);
  };
  const { source } = sourceFor(site, { watch });
  t.after(() => source.stop());
  await source.start();
  assert.equal(source.index().pages.size, 1);
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const poll = () => (inner.active().length === 1 ? resolve() : Date.now() > deadline ? reject(new Error('not armed')) : setTimeout(poll, 5));
    poll();
  });
});

test('stop() closes the watcher and every timer, also mid-batch and with retries pending', async (t) => {
  const site = await makeSite({ 'a.md': page('a') });
  t.after(site.cleanup);
  const baseline = handleCounts();
  const { source, watch } = sourceFor(site, { rescanIntervalMs: 50, debounceMs: 200 });
  await source.start();
  await put(site.contentRoot, 'a.md', page('a', { title: 'Pending' }));
  watch.emit('a.md', 'change'); // debounce timer armed
  const pending = source.rescan(); // a batch sleeping between its two reads
  await new Promise((resolve) => setTimeout(resolve, 20));
  await source.stop();
  await pending;
  assert.equal(watch.active().length, 0);
  assert.deepEqual(handleCounts(), baseline);
  await source.stop(); // idempotent
  await source.rescan(); // safe after stop; returns the last index
});

test('a process using the real fs.watch exits by itself after stop()', { timeout: 90000 }, async (t) => {
  const site = await makeSite({ 'a.md': page('a') });
  t.after(site.cleanup);
  const script = path.join(site.cwd, 'run.mjs');
  await writeFile(
    script,
    `import { createContentSource } from ${JSON.stringify(SOURCE_MODULE)};
const source = createContentSource({ cwd: ${JSON.stringify(site.cwd)}, debounceMs: 20, rescanIntervalMs: 50 });
await source.start();
await source.rescan();
await source.stop();
console.log('stopped ' + source.index().pages.size);
`,
  );
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`child did not exit after stop(): ${output}`));
    }, 60000); // generous: closing FSEvents watchers can block for seconds on a loaded macOS host
    child.on('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  assert.equal(code, 0, output);
  assert.match(output, /stopped 1/);
});

/** Whether fs.watch (recursive) delivers events here at all (some sandboxes block FSEvents/inotify). */
async function realWatchWorks(directory) {
  return new Promise((resolve) => {
    let watcher;
    const done = (value) => {
      clearTimeout(timer);
      clearInterval(writer);
      watcher?.close();
      resolve(value);
    };
    try {
      watcher = fsWatch(directory, { recursive: true }, () => done(true));
    } catch {
      resolve(false);
      return;
    }
    let n = 0;
    const writer = setInterval(() => writeFile(path.join(directory, '.probe'), String(n++)).catch(() => {}), 50);
    const timer = setTimeout(() => done(false), 2000);
  });
}

test('real fs.watch: edit, add and rename in a subdirectory are seen without rescans', async (t) => {
  const site = await makeSite({ 'a.md': page('a'), 'sub/b.md': page('b') });
  t.after(site.cleanup);
  if (!(await realWatchWorks(site.contentRoot))) {
    t.skip('fs.watch delivers no events in this environment (sandbox); covered by the injected watcher tests');
    return;
  }
  const rec = recorder();
  const watch = deliveredWatch();
  const source = createContentSource({ cwd: site.cwd, debounceMs: DEBOUNCE, rescanIntervalMs: 0, onChange: rec.onChange, watch });
  t.after(() => source.stop());
  await source.start();
  // The source's watcher is live only once the OS delivers to it: fs.watch()
  // returns before the FSEvents stream runs (writes before that are never
  // reported). A dotfile (ignored by the source) is rewritten until it arrives;
  // events are delivered in order, so late events for the files makeSite
  // created arrive before it and are not mistaken for the edits below.
  if (!(await watch.ready(site.contentRoot))) {
    t.skip(`fs.watch delivered no event to the source's watcher within ${DELIVERY_MS} ms (OS event backlog); covered by the injected watcher tests`);
    return;
  }
  // Each step: the mutation, then the OS delivery of its event (an environment
  // latency, unbounded on a loaded macOS host whose fseventsd is saturated),
  // then the source's batch, which must follow the delivered event promptly.
  const step = async (mutate, names, predicate) => {
    watch.clear();
    const from = rec.batches.length;
    await mutate();
    if (!(await watch.delivered(names))) return null;
    return rec.waitFor(predicate, { from, timeoutMs: 5000 });
  };
  const steps = [
    [() => put(site.contentRoot, 'sub/b.md', page('b', { title: 'Watched' })), ['sub/b.md'], hasEvent('changed', 'content/sub/b.md')],
    [() => put(site.contentRoot, 'sub/c.md', page('c')), ['sub/c.md'], hasEvent('added', 'content/sub/c.md')],
    [() => rename(path.join(site.contentRoot, 'a.md'), path.join(site.contentRoot, 'sub/a2.md')), ['a.md', 'sub/a2.md'], hasEvent('renamed')],
  ];
  let batch;
  for (const [mutate, names, predicate] of steps) {
    batch = await step(mutate, names, predicate);
    if (batch === null) {
      t.skip(`fs.watch delivered no event for ${names.join(' / ')} within ${DELIVERY_MS} ms (OS event backlog); covered by the injected watcher tests`);
      return;
    }
  }
  assert.deepEqual(batch.events.filter((e) => e.type === 'renamed'), [
    { type: 'renamed', id: 'a', file: 'content/sub/a2.md', previousFile: 'content/a.md' },
  ]);
  assert.ok(!rec.events().some((e) => e.type === 'removed'));
  // Delivery was observed on the source's own (only) watcher: it was never closed or re-armed.
  assert.equal(watch.watchers.length, 1);
  assert.equal(watch.watchers[0].closed, false);
});

/** Upper bound for the OS to deliver one event (environment latency, not the source's). */
const DELIVERY_MS = 30000;

/**
 * The real fs.watch for the source, recording which names the OS delivered to
 * the source's watcher (every event is still passed on unchanged).
 */
function deliveredWatch() {
  let names = [];
  let waiters = [];
  const watchers = [];
  const factory = (root, options, listener) => {
    const real = fsWatch(root, options, (type, filename) => {
      const name = filename === null || filename === undefined ? '' : String(filename).split(path.sep).join('/');
      names.push(name);
      waiters = waiters.filter((w) => !w.match(name) || (w.done(true), false));
      listener(type, filename);
    });
    const entry = { closed: false };
    const close = real.close.bind(real);
    real.close = () => {
      entry.closed = true;
      close();
    };
    watchers.push(entry);
    return real;
  };
  const wait = (match, timeoutMs = DELIVERY_MS) =>
    new Promise((resolve) => {
      if (names.some(match)) return resolve(true);
      const timer = setTimeout(() => {
        waiters = waiters.filter((w) => w !== waiter);
        resolve(false);
      }, timeoutMs);
      const waiter = { match, done: (value) => (clearTimeout(timer), resolve(value)) };
      waiters.push(waiter);
    });
  factory.watchers = watchers;
  factory.clear = () => {
    names = [];
  };
  factory.delivered = (wanted) => wait((name) => wanted.includes(name));
  factory.ready = async (contentRoot) => {
    let n = 0;
    const writer = setInterval(() => writeFile(path.join(contentRoot, '.ready'), String(n++)).catch(() => {}), 50);
    try {
      return await wait((name) => name === '.ready');
    } finally {
      clearInterval(writer);
    }
  };
  return factory;
}

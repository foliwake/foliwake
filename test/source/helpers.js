// Shared helpers for file source tests.

import '../isolate-ledger.js';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createContentSource } from '../../dist/source/index.js';

export const DEBOUNCE = 40;

export function page(id, { pagePath = `/${id}`, title = `Title ${id}`, body = `# Heading ${id}\n\nText.\n` } = {}) {
  return `---\nid: ${id}\npath: ${pagePath}\ntitle: ${title}\n---\n\n${body}`;
}

export function digest(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

export async function makeSite(files = {}) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-source-test-')));
  const contentRoot = path.join(cwd, 'content');
  await mkdir(contentRoot, { recursive: true });
  for (const [name, text] of Object.entries(files)) await put(contentRoot, name, text);
  return { cwd, contentRoot, cleanup: () => rm(cwd, { recursive: true, force: true }) };
}

export async function put(contentRoot, name, text) {
  const target = path.join(contentRoot, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
}

/**
 * fs.watch-compatible fake. Tests call `emit(name)` after mutating the
 * filesystem, exactly as fs.watch would report; `drop = true` loses events.
 */
export function fakeWatch() {
  const watchers = [];
  const factory = (root, options, listener) => {
    const watcher = new EventEmitter();
    watcher.root = root;
    watcher.options = options;
    watcher.closed = false;
    watcher.listener = listener;
    watcher.close = () => {
      watcher.closed = true;
    };
    watchers.push(watcher);
    return watcher;
  };
  factory.watchers = watchers;
  factory.drop = false;
  factory.active = () => watchers.filter((w) => !w.closed);
  factory.emit = (name, type = 'rename') => {
    if (factory.drop) return;
    for (const watcher of factory.active()) watcher.listener(type, name);
  };
  return factory;
}

/** Records every onChange batch and lets tests wait for one matching a predicate. */
export function recorder() {
  const batches = [];
  const waiters = [];
  const onChange = (batch) => {
    batches.push(batch);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(batch)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(batch);
      }
    }
  };
  // Waits for a batch with index >= `from` matching the predicate.
  const waitFor = (predicate, { from = 0, timeoutMs = 3000, label = 'batch' } = {}) =>
    new Promise((resolve, reject) => {
      const existing = batches.slice(from).find((batch) => predicate(batch));
      if (existing) return resolve(existing);
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error(`timed out waiting for ${label}; batches: ${JSON.stringify(batches)}`));
        }, timeoutMs),
      };
      waiters.push(waiter);
    });
  const events = () => batches.flatMap((batch) => batch.events);
  return { batches, onChange, waitFor, events };
}

export const hasEvent = (type, file) => (batch) =>
  batch.events.some((event) => event.type === type && (file === undefined || event.file === file));

/** Resolves after `ms` of quiet; used only to assert that nothing else happens. */
export const quiet = (ms = DEBOUNCE * 4) => new Promise((resolve) => setTimeout(resolve, ms));

export function sourceFor(site, options = {}) {
  const rec = recorder();
  const watch = options.watch ?? fakeWatch();
  const source = createContentSource({
    cwd: site.cwd,
    contentRoot: site.contentRoot,
    debounceMs: DEBOUNCE,
    rescanIntervalMs: 0,
    rearmIntervalMs: 25,
    onChange: rec.onChange,
    onError: () => {},
    watch,
    ...options,
  });
  return { source, rec, watch };
}

const LONG_LIVED = new Set(['Timeout', 'Immediate', 'FSEventWrap', 'StatWatcher']);

/** Our own handles (timers, fs watchers) currently keeping the event loop alive. */
export function handleCounts() {
  const counts = {};
  for (const name of process.getActiveResourcesInfo()) {
    if (!LONG_LIVED.has(name)) continue; // in-flight fs requests are transient
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

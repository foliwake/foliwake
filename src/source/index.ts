// File source.
//
// Keeps an index of the Markdown pages under the content root, updated from
// fs.watch events (debounced) and from full rescans (periodic and on demand).
// A file is accepted only when two reads separated by `debounceMs` give the
// same bytes. Validation runs `buildSite` (validation only) on a private
// snapshot of the *accepted* bytes, so diagnostics always describe exactly the
// bytes behind `sourceDigest` and never a half-written file. The source only
// reports: it never publishes or unpublishes anything.

import { watch as fsWatch } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { diffIndexes, fingerprintOf } from './index-diff.js';
import { compareText, errorCode, isIgnoredName, isPageCandidate, listCandidates, observe, sameObservation, toPosix } from './scan.js';
import type { ContentSource, ContentSourceOptions, ContentWatcher, IndexState, Observation, SourceEvent, SourceIndex } from './source-types.js';
import { validateStep } from './validate.js';

export type { ContentSource, ContentSourceOptions, ContentWatcher, FileState, IdCollision, SourceChange, SourceEvent, SourceIndex, WatchFactory } from './source-types.js';
export { isPageCandidate } from './scan.js';

const MAX_BACKOFF_FACTOR = 32;
const MAX_BACKOFF_MS = 5000;

/**
 * A content root's identity. Linux file systems (ext4, tmpfs) hand a freed inode number straight to the next
 * directory, so a root removed and recreated can keep `dev:ino`; its creation time tells them apart. Where the file
 * system records no creation time, Node reports 0 and the identity is `dev:ino` alone. Null: no directory there.
 */
async function rootIdentityOf(root: string): Promise<string | null> {
  try {
    const info = await stat(root, { bigint: true });
    return info.isDirectory() ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : null;
  } catch {
    return null;
  }
}

/** The file source; options are documented on ContentSourceOptions. */
export function createContentSource({
  cwd,
  contentRoot,
  debounceMs = 150,
  rescanIntervalMs = 30000,
  rearmIntervalMs = 1000,
  onChange = () => {},
  onError = (error) => console.error('[content source]', error),
  watch = fsWatch,
}: ContentSourceOptions = {}): ContentSource {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new TypeError('createContentSource: `cwd` must be an absolute path');
  }
  const workDir: string = cwd; // the checked value, for the functions below
  const root = contentRoot ?? path.join(cwd, 'content');
  if (!path.isAbsolute(root)) throw new TypeError('createContentSource: `contentRoot` must be an absolute path');
  for (const [name, value] of Object.entries({ debounceMs, rescanIntervalMs, rearmIntervalMs })) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`createContentSource: \`${name}\` must be a non-negative number`);
    }
  }
  if (typeof onChange !== 'function') throw new TypeError('createContentSource: `onChange` must be a function');
  if (typeof watch !== 'function') throw new TypeError('createContentSource: `watch` must be a function');

  // Accepted observations, keyed by content-root-relative posix path.
  const accepted = new Map<string, Observation>();
  let current: IndexState = { pages: new Map(), files: new Map(), collisions: [], generation: 0 };
  let fingerprint = '';

  let started = false;
  let stopped = false;
  let watcher: ContentWatcher | null = null;
  let watchedIdentity: string | null = null; // `${dev}:${ino}` of the root the watcher was armed on
  let rearmTimer: NodeJS.Timeout | null = null;
  let rescanTimer: NodeJS.Timeout | null = null;
  let debounceTimer: NodeJS.Timeout | null = null;
  let firstDirtyAt = 0;
  const dirty = new Set<string>();
  const unstable = new Map<string, { attempts: number; timer: NodeJS.Timeout | null; reported: boolean }>(); // relative → { attempts, timer, reported }
  const sleepers = new Set<{ resolve: () => void; timer: NodeJS.Timeout }>();
  let chain: Promise<unknown> = Promise.resolve();
  let fullQueued: Promise<SourceIndex> | null = null;

  const fileOf = (relative: string): string => toPosix(path.relative(workDir, path.join(root, ...relative.split('/'))));
  const validate = validateStep({ workDir, root, fileOf });

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (stopped) return resolve();
      const entry: { resolve: () => void; timer: NodeJS.Timeout } = { resolve, timer: setTimeout(() => {
        sleepers.delete(entry);
        resolve();
      }, ms) };
      sleepers.add(entry);
    });

  // ---- watcher ---------------------------------------------------------

  function closeWatcher(): void {
    if (!watcher) return;
    const w = watcher;
    watcher = null;
    watchedIdentity = null;
    try {
      w.close();
    } catch {
      // already closed
    }
  }

  function scheduleRearm(): void {
    if (stopped || !started || rearmTimer) return;
    rearmTimer = setTimeout(async () => {
      rearmTimer = null;
      if (stopped) return;
      if (await armWatcher()) enqueueFull();
      else scheduleRearm();
    }, Math.max(rearmIntervalMs, 1));
  }


  async function armWatcher(): Promise<boolean> {
    closeWatcher();
    const identity = await rootIdentityOf(root);
    // Another arm may have completed while we awaited; never leak a watcher.
    closeWatcher();
    if (stopped || identity === null) return false;
    try {
      const w = watch(root, { recursive: true }, (eventType, filename) => onWatchEvent(filename));
      w.on?.('error', (error) => {
        if (watcher !== w) return;
        onError(Object.assign(new Error(`content watcher failed (${errorCode(error) ?? 'error'}); falling back to rescans`), { cause: error }));
        closeWatcher();
        enqueueFull();
        scheduleRearm();
      });
      watcher = w;
      watchedIdentity = identity;
      return true;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        onError(Object.assign(new Error(`content watcher cannot start (${errorCode(error) ?? 'error'})`), { cause: error }));
      }
      return false;
    }
  }

  /** Re-arms the watcher if the root vanished or was replaced (another inode or creation time). */
  async function checkWatcher(): Promise<void> {
    if (!started || stopped) return;
    const identity = await rootIdentityOf(root);
    if (identity === null) {
      if (watcher) closeWatcher();
      scheduleRearm();
    } else if (identity !== watchedIdentity) {
      if (!(await armWatcher())) scheduleRearm();
    }
  }

  function onWatchEvent(filename: string | Buffer | null | undefined): void {
    if (stopped) return;
    const relative = filename === null || filename === undefined ? '' : toPosix(String(filename));
    if (relative === '' || relative === '.') {
      // No name (or the root itself): only a full rescan can tell what changed.
      enqueueFull();
      return;
    }
    if (isIgnoredName(relative)) return;
    if (isPageCandidate(relative)) dirty.add(relative);
    // Non-page names (directories, renamed folders) still trigger a batch:
    // every batch re-lists the tree and checks appeared/vanished files.
    scheduleDebounced();
  }

  function scheduleDebounced(): void {
    if (stopped) return;
    const now = Date.now();
    if (!debounceTimer) firstDirtyAt = now;
    clearTimeout(debounceTimer ?? undefined);
    // Trailing debounce, bounded so continuous activity cannot starve a batch.
    const delay = Math.max(0, Math.min(debounceMs, firstDirtyAt + debounceMs * 10 - now));
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      enqueue(() => runBatch({ full: false }));
    }, delay);
  }

  // ---- batches ---------------------------------------------------------

  function enqueue(task: () => Promise<SourceIndex>): Promise<SourceIndex> {
    const result = chain.then(() => (stopped ? snapshotIndex() : task()));
    result.catch(() => {}); // reported once through onError below
    chain = result.catch((error) => {
      onError(error);
    });
    return result;
  }

  function enqueueFull(): Promise<SourceIndex> {
    if (stopped) return Promise.resolve(snapshotIndex());
    if (!fullQueued) {
      fullQueued = enqueue(() => {
        fullQueued = null;
        return runBatch({ full: true });
      });
    }
    return fullQueued;
  }

  function scheduleRetry(relative: string): void {
    const entry = unstable.get(relative);
    if (!entry || stopped || !started) return;
    clearTimeout(entry.timer ?? undefined);
    const factor = Math.min(2 ** entry.attempts, MAX_BACKOFF_FACTOR);
    const delay = Math.min(Math.max(debounceMs, 1) * factor, Math.max(MAX_BACKOFF_MS, debounceMs));
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (stopped) return;
      dirty.add(relative);
      enqueue(() => runBatch({ full: false }));
    }, delay);
  }

  async function runBatch({ full }: { full: boolean }): Promise<SourceIndex> {
    if (stopped) return snapshotIndex();
    await checkWatcher();

    const listed = (await listCandidates(root)) ?? [];
    const listedSet = new Set(listed);
    const toCheck = new Set<string>();
    if (full) {
      for (const relative of listed) toCheck.add(relative);
    } else {
      for (const relative of dirty) toCheck.add(relative);
      for (const relative of listed) if (!accepted.has(relative)) toCheck.add(relative);
    }
    for (const relative of accepted.keys()) if (!listedSet.has(relative)) toCheck.add(relative);
    for (const relative of toCheck) dirty.delete(relative);

    const absolute = (relative: string): string => path.join(root, ...relative.split('/'));
    const first = new Map<string, Observation>();
    for (const relative of [...toCheck].sort(compareText)) {
      const observation = await observe(absolute(relative));
      if (!sameObservation(observation, accepted.get(relative))) first.set(relative, observation);
      else if (unstable.has(relative)) settleUnstable(relative);
    }
    if (first.size === 0) return snapshotIndex();

    await sleep(debounceMs);
    if (stopped) return snapshotIndex();

    const events: SourceEvent[] = [];
    const stable = new Map<string, Observation>();
    for (const [relative, observation] of first) {
      const second = await observe(absolute(relative));
      if (sameObservation(observation, second)) {
        stable.set(relative, second);
        continue;
      }
      let entry = unstable.get(relative);
      if (!entry) {
        entry = { attempts: 0, timer: null, reported: false };
        unstable.set(relative, entry);
      }
      entry.attempts += 1;
      if (!entry.reported) {
        entry.reported = true;
        events.push({ type: 'unstable', id: current.files.get(fileOf(relative))?.id ?? null, file: fileOf(relative) });
      }
      scheduleRetry(relative);
    }

    let next: IndexState | null = null;
    if (stable.size > 0) {
      const candidate = new Map(accepted);
      for (const [relative, observation] of stable) {
        if (observation.kind === 'missing') candidate.delete(relative);
        else candidate.set(relative, observation);
      }
      next = await validate(candidate);
      if (stopped) return snapshotIndex();
      for (const [relative, observation] of stable) {
        if (observation.kind === 'missing') accepted.delete(relative);
        else accepted.set(relative, observation);
        if (unstable.has(relative)) settleUnstable(relative);
      }
    }

    let generationChanged = false;
    if (next) {
      events.push(...diffIndexes(current, next));
      const nextFingerprint = fingerprintOf(next);
      if (nextFingerprint !== fingerprint) {
        fingerprint = nextFingerprint;
        next.generation = current.generation + 1;
        current = next;
        generationChanged = true;
      }
    }
    if (events.length > 0 || generationChanged) {
      try {
        onChange({ generation: current.generation, events });
      } catch (error) {
        onError(error);
      }
    }
    return snapshotIndex();
  }

  function settleUnstable(relative: string): void {
    const entry = unstable.get(relative);
    if (!entry) return;
    clearTimeout(entry.timer ?? undefined);
    unstable.delete(relative);
  }

  function snapshotIndex(): SourceIndex {
    return {
      pages: new Map(current.pages),
      files: new Map(current.files),
      collisions: [...current.collisions],
      generation: current.generation,
    };
  }

  // ---- public API ------------------------------------------------------

  return {
    /** Initial full scan, then the recursive watcher and periodic rescans. */
    async start() {
      if (started) throw new Error('createContentSource: already started');
      if (stopped) throw new Error('createContentSource: stopped');
      started = true;
      // Watch first so nothing written during the initial scan is missed.
      if (!(await armWatcher())) scheduleRearm();
      if (rescanIntervalMs > 0) {
        rescanTimer = setInterval(() => {
          enqueueFull();
        }, rescanIntervalMs);
      }
      await enqueueFull();
    },

    /** On-demand full scan. Works without start() as a one-shot scan. Returns the index. */
    rescan() {
      return enqueueFull();
    },

    index: snapshotIndex,

    /** Closes the watcher and every timer; waits for a running batch to finish. */
    async stop() {
      if (stopped) return;
      stopped = true;
      closeWatcher();
      clearTimeout(rearmTimer ?? undefined);
      clearInterval(rescanTimer ?? undefined);
      clearTimeout(debounceTimer ?? undefined);
      rearmTimer = rescanTimer = debounceTimer = null;
      for (const entry of unstable.values()) clearTimeout(entry.timer ?? undefined);
      unstable.clear();
      for (const sleeper of sleepers) {
        clearTimeout(sleeper.timer);
        sleeper.resolve();
      }
      sleepers.clear();
      await chain;
    },
  };
}

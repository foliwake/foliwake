// createTestRepository (foliwake/plugin-testing): the draft Git acquisition
// RepositoryAccess over an in-memory tree with real Git object ids, for
// connector unit tests without HTTP. TEST-ONLY. It uses the engine's own
// request checker and the same access semantics as the real providers:
// entries() = the Git tree (Git order; trees, symlinks, gitlinks listed),
// include filters what is readable, never the listing; one commit per
// session; the same documented failures (SOURCE_ITEM_MISSING,
// SOURCE_UNSUPPORTED, SOURCE_LIMIT_EXCEEDED, SOURCE_INVALID_OUTPUT before
// pin(), SOURCE_CANCELLED after an abort), never a raw library error.
import { createHash } from 'node:crypto';

import type { RepositoryAccess, RepositoryEntry, RepositoryPin, RepositoryRequest, SourceErrorCode } from '../plugin-api.js';
import { AcquisitionError, fail } from './errors.js';
import { type TreeRow, blobOid, gitOrder, isLfsPointer, treeIdOf } from './githash.js';
import { type CheckedRepositoryRequest, checkRepositoryRequest, sameRequest, selectedBy } from './request.js';

/** A file of the test tree: bytes or text (mode 100644), or an explicit mode, a symlink or a gitlink. */
export type TestTreeValue = string | Uint8Array | { mode: '100644' | '100755'; data: string | Uint8Array } | { symlink: string } | { gitlink: string };

export interface TestRepositoryOptions {
  /** Repository-relative paths → contents (the subfolder of the request selects a part). */
  tree: Readonly<Record<string, TestTreeValue>>;
  /** Credential field names the plugin declares (default ['token']) and their values (for auth checks). */
  credentialNames?: readonly string[];
  credentials?: Readonly<Record<string, string>>;
  /** Per-blob cap (default 20 MiB, like the engine's max(maxPageBytes, maxMediaBytes) default). */
  maxBlobBytes?: number;
  /** Simulated failures: thrown by resolve()/pin() (code, retryable, retryAfterMs as given). */
  failures?: { resolve?: { code: SourceErrorCode; message?: string; retryable?: boolean; retryAfterMs?: number | null }; pin?: { code: SourceErrorCode; message?: string; retryable?: boolean; retryAfterMs?: number | null } };
}

export interface TestRepository {
  /** For SessionContext.requestRepository during create(); call `endCreate()` after create() returned. */
  requestRepository(request: RepositoryRequest): void;
  /** Marks create() as returned: later requestRepository() calls fail like the engine's. */
  endCreate(): void;
  /** The checked request (null before one was made). */
  request(): CheckedRepositoryRequest | null;
  /** op.repository for one operation (a new frozen object, bound to its signal). */
  repositoryFor(op?: { signal?: AbortSignal }): RepositoryAccess;
  /** Moves the branch to a new commit with this tree (an already pinned session is unaffected). */
  commit(tree: Readonly<Record<string, TestTreeValue>>): string;
}

const enc = new TextEncoder();
const bytesOf = (v: string | Uint8Array): Uint8Array => (typeof v === 'string' ? enc.encode(v) : v);

interface Built {
  commit: string;
  rows: TreeRow[];
  blobs: Map<string, Uint8Array>;
  folder: { kind: 'tree'; oid: string } | { kind: 'missing' } | { kind: 'blob' | 'commit' };
}

function build(tree: Readonly<Record<string, TestTreeValue>>, subfolder: string, counter: number): Built {
  const all: TreeRow[] = [];
  const blobs = new Map<string, Uint8Array>();
  for (const [path, value] of Object.entries(tree)) {
    if (typeof value === 'object' && !(value instanceof Uint8Array) && 'gitlink' in value) all.push({ path, mode: '160000', type: 'commit', oid: value.gitlink, size: null });
    else {
      let data: Uint8Array;
      let mode = '100644';
      if (typeof value === 'object' && !(value instanceof Uint8Array) && 'symlink' in value) {
        data = enc.encode(value.symlink);
        mode = '120000';
      } else if (typeof value === 'object' && !(value instanceof Uint8Array) && 'mode' in value) {
        data = bytesOf(value.data);
        mode = value.mode;
      } else data = bytesOf(value as string | Uint8Array);
      const oid = blobOid(data);
      blobs.set(oid, data);
      all.push({ path, mode, type: 'blob', oid, size: data.byteLength });
    }
  }
  // Trees: every parent directory, ids computed bottom-up like Git.
  const dirs = new Set<string>();
  for (const r of all) {
    const parts = r.path.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
  }
  const ids = new Map<string, string>();
  const childrenOf = (dir: string): Array<{ name: string; mode: string; type: TreeRow['type']; oid: string }> => {
    const prefix = dir === '' ? '' : `${dir}/`;
    const out: Array<{ name: string; mode: string; type: TreeRow['type']; oid: string }> = [];
    for (const r of all) if (r.path.startsWith(prefix) && !r.path.slice(prefix.length).includes('/')) out.push({ name: r.path.slice(prefix.length), mode: r.mode, type: r.type, oid: r.oid });
    for (const d of dirs) if (d.startsWith(prefix) && d !== dir && !d.slice(prefix.length).includes('/')) out.push({ name: d.slice(prefix.length), mode: '40000', type: 'tree', oid: ids.get(d) as string });
    return out;
  };
  for (const d of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length)) ids.set(d, treeIdOf(childrenOf(d)) as string);
  const rootId = treeIdOf(childrenOf('')) as string;
  ids.set('', rootId);
  const rows: TreeRow[] = [...all, ...[...dirs].map((d) => ({ path: d, mode: '040000', type: 'tree' as const, oid: ids.get(d) as string, size: null }))];
  let folder: Built['folder'];
  if (subfolder === '' || ids.has(subfolder)) folder = { kind: 'tree', oid: ids.get(subfolder) as string };
  else {
    const hit = all.find((r) => r.path === subfolder);
    folder = hit ? { kind: hit.type === 'commit' ? 'commit' : 'blob' } : { kind: 'missing' };
  }
  const prefix = subfolder === '' ? '' : `${subfolder}/`;
  const inFolder = rows.filter((r) => r.path.startsWith(prefix) && r.path !== subfolder).map((r) => ({ ...r, path: r.path.slice(prefix.length) }));
  inFolder.sort(gitOrder);
  const commit = createHash('sha1').update(`test-commit ${counter} ${rootId}`).digest('hex');
  return { commit, rows: inFolder, blobs, folder };
}

export function createTestRepository(options: TestRepositoryOptions): TestRepository {
  let tree = options.tree;
  let counter = 0;
  let creating = true;
  let checked: CheckedRepositoryRequest | null = null;
  let resolved: Built | null = null;
  let pinned: { pin: RepositoryPin; entries: readonly RepositoryEntry[]; byPath: Map<string, { entry: RepositoryEntry; selected: boolean; capped: boolean; data: Uint8Array | null }> } | null = null;
  const cap = options.maxBlobBytes ?? 20 * 1024 * 1024;
  const failure = (f: NonNullable<TestRepositoryOptions['failures']>['resolve']): AcquisitionError => new AcquisitionError(f!.code, f!.message ?? `simulated ${f!.code}`, { retryable: f!.retryable, retryAfterMs: f!.retryAfterMs ?? null });

  const resolve = (): Built => {
    if (!checked) throw fail('SOURCE_UNSUPPORTED', 'no repository was requested during create()', { retryable: false });
    if (options.failures?.resolve) throw failure(options.failures.resolve);
    resolved ??= build(tree, checked.subfolder, counter);
    return resolved;
  };
  const pin = (): NonNullable<typeof pinned> => {
    if (pinned) return pinned;
    const built = resolve();
    if (options.failures?.pin) throw failure(options.failures.pin);
    if (built.folder.kind === 'missing') throw fail('SOURCE_CONFIG_INVALID', `the configured subfolder does not exist at commit ${built.commit}`, { retryable: false });
    if (built.folder.kind !== 'tree') throw fail('SOURCE_CONFIG_INVALID', `the configured subfolder is not a folder at commit ${built.commit} (it is a ${built.folder.kind === 'commit' ? 'submodule' : 'file'})`, { retryable: false });
    const request = checked as CheckedRepositoryRequest;
    const byPath = new Map<string, { entry: RepositoryEntry; selected: boolean; capped: boolean; data: Uint8Array | null }>();
    const entries = built.rows.map((r) => {
      const regular = r.type === 'blob' && r.mode !== '120000';
      const selected = selectedBy(request.include, r.path);
      const capped = r.size !== null && r.size > cap;
      const data = regular && selected && !capped ? (built.blobs.get(r.oid) ?? null) : null;
      const entry: RepositoryEntry = Object.freeze({ path: r.path, rawPathBase64: null, type: r.type, mode: r.mode, oid: r.oid, size: r.size, readable: data !== null, lfsPointer: data !== null ? isLfsPointer(data) : null });
      byPath.set(r.path, { entry, selected, capped, data });
      return entry;
    });
    pinned = { pin: Object.freeze({ commit: built.commit, treeOid: built.folder.oid, provider: request.provider }), entries: Object.freeze(entries), byPath };
    return pinned;
  };

  return {
    requestRepository(request) {
      if (!creating) throw fail('SOURCE_UNSUPPORTED', 'requestRepository: only during create()', { retryable: false });
      const next = checkRepositoryRequest(request, { credentialNames: options.credentialNames ?? ['token'], credentials: options.credentials ?? {}, httpsPorts: [] });
      if (checked && !sameRequest(checked, next)) throw fail('SOURCE_CONFIG_INVALID', 'requestRepository: a second, different request in one session', { retryable: false });
      checked = next;
    },
    endCreate() {
      creating = false;
    },
    request: () => checked,
    commit(next) {
      tree = next;
      counter += 1;
      // A session that already resolved keeps its commit (one commit per session).
      return build(tree, checked?.subfolder ?? '', counter).commit;
    },
    repositoryFor(op = {}) {
      const guard = async <T>(run: () => T): Promise<T> => {
        if (op.signal?.aborted) throw fail('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: false });
        return run();
      };
      return Object.freeze({
        resolve: () => guard(() => Object.freeze({ commit: resolve().commit })),
        pin: () => guard(() => pin().pin),
        entries: () =>
          guard(() => {
            if (!pinned) throw fail('SOURCE_INVALID_OUTPUT', 'entries() before pin(): call pin() first', { retryable: false });
            return pinned.entries;
          }),
        read: (path: string, maxBytes: number) => guard(() => readSelected(pinned, cap, path, maxBytes)),
        // One blob outside the selection, as the engine downloads it apart (reads.ts readOutside).
        readOutside: (path: string, maxBytes: number) => guard(() => readAnyBlob(pinned, cap, resolve().blobs, path, maxBytes)),
      });
    },
  };
}

type TestPin = { byPath: Map<string, { entry: RepositoryEntry; selected: boolean; capped: boolean; data: Uint8Array | null }> } | null;

// The listed regular blob at `path`, or the failure read() and readOutside() give.
function regularHit(pinned: TestPin, path: string, what: string) {
  if (!pinned) throw fail('SOURCE_INVALID_OUTPUT', `${what}() before pin(): call pin() first`, { retryable: false });
  const hit = pinned.byPath.get(path);
  if (!hit) throw fail('SOURCE_ITEM_MISSING', `${what}(): the path is not in the pinned tree`, { retryable: false });
  const e = hit.entry;
  if (e.type !== 'blob' || e.mode === '120000') throw fail('SOURCE_UNSUPPORTED', `${what}(): not a regular file (${e.type === 'tree' ? 'a directory' : e.type === 'commit' ? 'a submodule' : 'a symbolic link'})`, { retryable: false });
  return hit;
}

function readSelected(pinned: TestPin, cap: number, path: string, maxBytes: number): Uint8Array {
  if (!pinned) throw fail('SOURCE_INVALID_OUTPUT', 'read() before pin(): call pin() first', { retryable: false });
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw fail('SOURCE_INVALID_OUTPUT', 'read(): maxBytes must be a non-negative integer', { retryable: false });
  const hit = regularHit(pinned, path, 'read');
  const e = hit.entry;
  if (!hit.selected) throw fail('SOURCE_UNSUPPORTED', "read(): the file is excluded by this session's include filter (it was not downloaded)", { retryable: false });
  if (hit.capped) throw fail('SOURCE_LIMIT_EXCEEDED', `read(): the file is larger than the engine's per-file cap of ${cap} bytes`, { retryable: false });
  if ((e.size ?? 0) > maxBytes) throw fail('SOURCE_LIMIT_EXCEEDED', `read(): the file has ${e.size} bytes (limit ${maxBytes})`, { retryable: false });
  return new Uint8Array(hit.data as Uint8Array);
}

function readAnyBlob(pinned: TestPin, cap: number, blobs: ReadonlyMap<string, Uint8Array>, path: string, maxBytes: number): Uint8Array {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw fail('SOURCE_INVALID_OUTPUT', 'readOutside(): maxBytes must be a non-negative integer', { retryable: false });
  const hit = regularHit(pinned, path, 'readOutside');
  if (hit.selected) return readSelected(pinned, cap, path, maxBytes);
  if (hit.capped) throw fail('SOURCE_LIMIT_EXCEEDED', `readOutside(): the file is larger than the engine's per-file cap of ${cap} bytes`, { retryable: false });
  if ((hit.entry.size ?? 0) > maxBytes) throw fail('SOURCE_LIMIT_EXCEEDED', `readOutside(): the file has ${hit.entry.size} bytes (limit ${maxBytes})`, { retryable: false });
  const data = blobs.get(hit.entry.oid) ?? null;
  if (data === null) throw fail('SOURCE_UNAVAILABLE', 'readOutside(): the file is not stored', { retryable: true });
  if (data.byteLength > maxBytes) throw fail('SOURCE_LIMIT_EXCEEDED', `readOutside(): the file has ${data.byteLength} bytes (limit ${maxBytes})`, { retryable: false });
  return new Uint8Array(data);
}

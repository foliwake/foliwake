// The engine-owned Git acquisition (DRAFT): the repository a plugin requests during create()
// (SessionContext.requestRepository) and the read-only access to one pinned commit it then gets in
// every operation (OperationContext.repository). The plugin never connects to Git itself.
import type { SourceErrorCode } from './diagnostics.js';

/** DRAFT. A plugin's request for engine-owned Git acquisition (SessionContext.requestRepository). */
export interface RepositoryRequest {
  kind: 'git';
  /** https URL without user-info, query or fragment; a trailing `.git` is optional. */
  repository: string;
  /** v1: a branch, resolved to ONE commit per session. */
  ref: { kind: 'branch'; name: string };
  /** Posix path inside the repository, no leading/trailing slash, no `.`/`..`/empty segments; '' = the root. */
  subfolder: string;
  /** By reference to a credentialSchema field of this plugin (never a value); null/absent: anonymous. */
  auth?: RepositoryAuthorization | null;
  /**
   * 'auto' (default): github.com → github, gitlab.com → gitlab, any other host
   * → SOURCE_UNSUPPORTED. A self-managed GitLab needs 'gitlab' explicitly;
   * github.com is only ever 'github' and gitlab.com only 'gitlab'.
   */
  provider?: 'auto' | 'github' | 'gitlab';
  /**
   * Which blobs the engine downloads and stores (GAC-1/GAC-2: a filter of
   * DOWNLOADS, never of the listing). Every entry of the tree is still
   * listed; read() of a listed blob outside the selection fails with
   * SOURCE_UNSUPPORTED (distinct from SOURCE_ITEM_MISSING). Absent: every
   * regular blob up to the engine's per-blob cap.
   */
  include?: {
    /**
     * Lower-case file name suffixes, e.g. ['.md', '.png'] (`^\.[a-z0-9]{1,16}$`, at most 64),
     * matched ASCII case-insensitively on the last path segment.
     */
    extensions?: readonly string[];
    /**
     * false: skip every path with ANY folder-relative segment (a parent folder or the name)
     * starting with '.' (default true).
     */
    hidden?: boolean;
    /**
     * Exact folder-relative file paths to download besides the extensions (at most 128): the table files the
     * live code's collections name (SessionContext `tableFiles`).
     */
    paths?: readonly string[];
  };
}

/**
 * The engine derives each endpoint's header from the token
 * (GitHub: Bearer on the API, Basic on smart HTTP; GitLab: Bearer / Basic oauth2).
 */
export interface RepositoryAuthorization {
  /** A credentialSchema field name of this plugin. */
  credential: string;
  /** User name for smart-HTTP Basic (ls-refs) only; default per provider (GitHub x-access-token, GitLab oauth2). */
  username?: string;
}

/**
 * DRAFT. Read-only access to ONE pinned commit's subfolder tree. Every
 * method rejects with a RepositoryFailure (never a raw library error;
 * messages name scheme and host at most, never a signed URL or a token).
 */
export interface RepositoryAccess {
  /**
   * Resolves the branch (one smart-HTTP v2 ls-refs request) WITHOUT acquiring
   * anything; for checkConnection. Also checks access. The session keeps the
   * resolved commit: a later pin() in the same session pins exactly it.
   */
  resolve(): Promise<{ readonly commit: string }>;
  /**
   * Resolves the branch once per session and acquires and verifies the
   * subfolder tree of that commit (cache, per-file download or archive — the
   * engine chooses). Idempotent: every later call in the session returns the
   * same frozen pin. A missing subfolder, or one that is not a tree, is
   * SOURCE_CONFIG_INVALID — never an empty tree.
   */
  pin(): Promise<RepositoryPin>;
  /** Entries of the pinned subfolder tree (before pin(): SOURCE_INVALID_OUTPUT), Git tree order, frozen. */
  entries(): Promise<readonly RepositoryEntry[]>;
  /**
   * Bytes of one blob of the pinned tree (`path` as in entries(), compared
   * byte for byte). Never uses the network; re-hashed against its blob OID on
   * every read. Failures: unknown path → SOURCE_ITEM_MISSING; not a regular
   * blob (tree, symlink, gitlink) → SOURCE_UNSUPPORTED; excluded by
   * `include` → SOURCE_UNSUPPORTED; size > maxBytes or over the engine cap →
   * SOURCE_LIMIT_EXCEEDED; stored bytes corrupt → SOURCE_UNAVAILABLE
   * (retryable; the engine evicts the object).
   */
  read(path: string, maxBytes: number): Promise<Uint8Array>;
  /**
   * Bytes of one listed regular blob that `include` does not select (a table file only the waiting code names,
   * SessionContext `waitingTableFiles`), downloaded on demand against the same pin with a budget of its own: at
   * most `maxBytes` bytes and a few requests, never the job's download or request budget. A selected path reads as
   * read() does. The checks of read() apply, cached objects included: `maxBytes`, and the engine's per-file cap
   * (SOURCE_LIMIT_EXCEEDED); nothing over the cap is downloaded.
   */
  readOutside(path: string, maxBytes: number): Promise<Uint8Array>;
}

export interface RepositoryPin {
  /** The full commit id (40 hex; SHA-256 repositories are refused with SOURCE_UNSUPPORTED in v1). */
  readonly commit: string;
  /** Git tree id of the configured subfolder at `commit` (the root tree for ''). */
  readonly treeOid: string;
  readonly provider: 'github' | 'gitlab';
}

export interface RepositoryEntry {
  /** Subfolder-relative posix path exactly as in the Git tree (a safe display form when `rawPathBase64` is set). */
  readonly path: string;
  /** The original name bytes (base64) when the path is not valid UTF-8, else null. Never a file-system path. */
  readonly rawPathBase64: string | null;
  /** From the Git tree, never inferred from an archive: blob, tree (directory) or commit (gitlink). */
  readonly type: 'blob' | 'tree' | 'commit';
  /** Git mode: '100644' | '100755' | '120000' (symlink) | '160000' (gitlink) | '040000' (tree). */
  readonly mode: string;
  readonly oid: string;
  /**
   * Blob size in bytes when known (GitHub listings; every stored blob),
   * else null (trees, gitlinks, unstored GitLab blobs).
   */
  readonly size: number | null;
  /** The blob is stored and read() can return it (a regular blob selected by `include`, within the engine cap). */
  readonly readable: boolean;
  /**
   * A Git LFS pointer (blob < 1024 bytes starting with `version https://git-lfs.github.com/spec/`);
   * null when not stored (unknown).
   */
  readonly lfsPointer: boolean | null;
}

/** What every RepositoryAccess method rejects with: an Error with these fields. */
export interface RepositoryFailure extends Error {
  code: SourceErrorCode;
  retryable: boolean;
  /** For SOURCE_RATE_LIMITED: when the host may be asked again (ms from now), else null. */
  retryAfterMs: number | null;
}

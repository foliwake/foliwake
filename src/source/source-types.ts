// The file source's types, moved from index.ts: the page index, its
// change events, the watcher seam and the options; plus the internal observation and index types.
import type { Diagnostic } from '../content/diagnostics.js';

/** State of one Markdown file in the index (frozen). */
export interface FileState {
  id: string | null;
  path: string | null;
  title: string | null;
  /** cwd-relative posix path */
  file: string;
  /** digest of the accepted bytes; null when the file could not be read */
  sourceDigest: string | null;
  status: 'ok' | 'error';
  diagnostics: readonly Diagnostic[];
}

/** Two or more files claiming one page id (`files` sorted; the first wins). */
export interface IdCollision {
  id: string;
  files: readonly string[];
}

/** The page index: `pages` by id, `files` by cwd-relative file. */
export interface SourceIndex {
  pages: Map<string, Readonly<FileState>>;
  files: Map<string, Readonly<FileState>>;
  collisions: Array<Readonly<IdCollision>>;
  generation: number;
}

/** What changed between two accepted states (or a file that keeps changing). */
export type SourceEvent =
  | { type: 'added'; id: string | null; file: string }
  | { type: 'removed'; id: string | null; file: string }
  | { type: 'changed'; id: string | null; file: string; previousId?: string }
  | { type: 'renamed'; id: string | null; file: string; previousFile: string }
  | { type: 'collision'; id: string; file: string; files: string[] }
  | { type: 'unstable'; id: string | null; file: string };

export interface SourceChange {
  generation: number;
  events: SourceEvent[];
}

/** The part of an `fs.watch` watcher the source uses. */
export interface ContentWatcher {
  close(): void;
  on?(event: 'error', listener: (error: unknown) => void): unknown;
}

/** An `fs.watch`-compatible factory (tests pass their own). */
export type WatchFactory = (
  root: string,
  options: { recursive: boolean },
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => ContentWatcher;

export interface ContentSourceOptions {
  /** absolute working directory (required, checked at run time) */
  cwd?: string;
  /** absolute content root (default `<cwd>/content`) */
  contentRoot?: string | undefined;
  /** quiet interval and stability-check interval (default 150) */
  debounceMs?: number;
  /** periodic full rescan; 0 disables (default 30000) */
  rescanIntervalMs?: number;
  /** retry interval for a failed watcher (default 1000) */
  rearmIntervalMs?: number;
  onChange?: (change: SourceChange) => void;
  /** unexpected failures (default console.error) */
  onError?: (error: unknown) => void;
  watch?: WatchFactory;
}

export interface ContentSource {
  start(): Promise<void>;
  rescan(): Promise<SourceIndex>;
  index(): SourceIndex;
  stop(): Promise<void>;
}

// One read of a file.
export type Observation =
  { kind: 'file'; bytes: Buffer; size: number; digest: string } | { kind: 'missing' } | { kind: 'error'; code: string };

// Accepted state while validating: files and pages by id.
export type IndexState = SourceIndex;

export type DiffEvent = Exclude<SourceEvent, { type: 'unstable' }>;

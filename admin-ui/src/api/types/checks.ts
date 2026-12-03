// API types: checks. Re-exported by ../types.ts.

// ------------------------------------------------------------------ checks

/** §3 "Each check result carries { checkedAt, revision, settingsDigest? }". Other fields are assumed. */
export interface CheckResult {
  ok: boolean;
  checkedAt: string;
  revision: string;
  settingsDigest?: string;
  /** What was tested, e.g. the resolved folder, repository or bucket. */
  target?: string;
  /** One-line, redacted outcome. */
  message: string;
  items?: { name: string; ok: boolean; message: string }[];
  /** Source checks: first diagnostic code of a failed check (e.g. SOURCE_UNSUPPORTED). */
  code?: string | null;
}

/** Storage-write probe: §3 `cleanup: complete | incomplete (keys…)`. */
export interface StorageWriteResult extends CheckResult {
  prefix?: string;
  cleanup: 'complete' | 'incomplete' | 'not-needed';
  leftoverKeys?: string[];
}

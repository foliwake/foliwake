// Reading one listed Markdown file during discovery (discovery.ts): from the
// engine's item cache when the listing shows exactly the cached content, else
// downloaded and checked against its listed checksum (settle.ts); its native
// ID read (front-matter `id`, or the Drive file ID with `identity: "file-id"`).
// Every problem of a file becomes that page's item, never the whole scan's.
import { SourceFailure } from '@foliwake/google-docs/http';
import type { OperationContext } from 'foliwake/plugin-api';
import { frontMatterId, isValidPageId } from 'foliwake/plugin-helpers';

import * as errors from './errors.js';
import type { Problem } from './errors.js';
import { checkPage } from './incremental.js';
import { MAX_PATH } from './policy.js';
import type { Session } from './session.js';
import { downloadSettled } from './settle.js';
import type { Entry } from './tree.js';

export type PageItem = {
  nativeId: string;
  /** The `document` (folder-relative). */
  path: string;
  /** Drive-folder-relative path (author-facing origin); '' when it must not be shown. */
  file: string;
  /** The path as messages show it (shownPath: a placeholder for a secret-bearing name). */
  label: string;
  revision: string | null;
  bytes: Uint8Array | null;
  problem: null | Problem;
  /** a Google Docs document (`docs: read`): read by readPage, `bytes` stays null */
  doc?: Entry;
};

/** What readMarkdown counts for one scan, and the digest function of check records. */
export type ReadStats = {
  /** Markdown files read from the item cache */
  reused: number;
  /** null without the item cache */
  digestOf: ((secret: string) => string) | null;
  /** credential checks by mode (incremental.ts) */
  checks: { full: number; incremental: number; unchanged: number };
};

type Settled = Awaited<ReturnType<typeof downloadSettled>>;
type Cached = { meta: Readonly<Record<string, string | number | null>> } | null;

/** The item of a file whose name carries a credential value (or must not be shown): only its error. */
function secretNameItem(session: Session, entry: Entry, label: string, index: number): PageItem {
  const { safe, byFileId } = session;
  // With file-ID identity the (safe) Drive file ID keeps naming the page; only its name is withheld.
  const named = byFileId && !safe.leaks(entry.id) ? entry.id : `file:secret-name-${index}`;
  return {
    nativeId: named,
    path: '',
    file: '',
    label,
    revision: null,
    bytes: null,
    problem: errors.secretFileName(label),
  };
}

/** The listing's own refusals of a shown file (no checksum, a path or size over the limits), or null. */
function listingProblem(entry: Entry, file: string, op: OperationContext): Problem | null {
  if (entry.md5 === null) return errors.pageWithoutChecksum(file);
  if (file.length > MAX_PATH) return errors.pagePathTooLong(MAX_PATH);
  if (entry.size !== null && entry.size > op.limits.maxPageBytes) {
    return errors.pageTooLarge(file, entry.size, op.limits.maxPageBytes);
  }
  return null;
}

/**
 * The bytes of a listed file: the cached ones, else a settled download. A file-specific refusal is
 * returned as this page's problem; anything else (access, quota, network) fails the scan.
 */
async function bytesOfEntry(
  session: Session,
  op: OperationContext,
  entry: Entry,
  file: string,
  cachedBytes: Uint8Array | null,
): Promise<Settled | Problem> {
  try {
    const fromCache = cachedBytes === null ? null : { settled: true, bytes: cachedBytes, listed: entry };
    return fromCache ?? (await downloadSettled(session.drive, op, entry, op.limits.maxPageBytes, file, session.settle));
  } catch (error) {
    // A file-specific refusal is this page's error; anything else (access, quota, network) fails the scan.
    if (error instanceof SourceFailure && 'fileTooLarge' in error) {
      return { code: error.code, message: error.message, fix: error.fix };
    }
    throw error;
  }
}

/**
 * With the item cache, the check of a page against the CURRENT secrets of the session; stores a download (and
 * a cache hit with a new record). Returns whether the page leaked.
 */
async function checkedAgainstSecrets(
  session: Session,
  stats: ReadStats,
  entry: Entry,
  bytes: Uint8Array,
  cached: Cached,
) {
  const { safe, cache } = session;
  if (cache === null || stats.digestOf === null) return false;
  const text = new TextDecoder('utf-8').decode(bytes);
  const check = checkPage(text, safe.allSecrets(), stats.digestOf, cached?.meta ?? null);
  stats.checks[check.mode] += 1;
  if (check.leaked) return true;
  // A download is stored with its record; a cache hit only when a full check made a new one (incremental.ts).
  if (cached === null || check.record !== null) await cache.store(entry, bytes, check.record);
  return false;
}

/**
 * One Markdown file: from the item cache when its listing shows exactly the cached content, else
 * downloaded and checked against its listed checksum; its native ID read. A downloaded file is
 * cached once the full credential check of its text passed; one that fails it is this page's
 * error, so its fingerprint can never confirm it unread.
 * `stats` counts the files read from the cache and the checks; the session's digest function.
 */
export async function readMarkdown(
  session: Session,
  op: OperationContext,
  entry: Entry,
  index: number,
  stats: ReadStats,
): Promise<PageItem> {
  const { safe, cache, byFileId } = session;
  const label = safe.shownPath(entry.path, entry.id);
  const file = label === safe.drivePath(entry.path) ? label : '';
  // With file-ID identity every problem of a shown file is reported under the file's own native ID.
  const pseudo = file !== '' && file.length <= MAX_PATH ? `file:${entry.path}` : `file:long-path-${index}`;
  const fallback = byFileId && file !== '' ? entry.id : pseudo;
  const failed = (problem: Problem, nativeId: string | null = null): PageItem => ({
    nativeId: nativeId ?? fallback,
    path: entry.path,
    file,
    label,
    revision: entry.revision,
    bytes: null,
    problem,
  });
  if (entry.secretName || file === '') return secretNameItem(session, entry, label, index);
  const refused = listingProblem(entry, file, op);
  if (refused !== null) return failed(refused);
  const cached = cache === null ? null : await cache.reuse(entry);
  const cachedBytes = cached?.bytes ?? null;
  if (cachedBytes !== null) stats.reused += 1;
  const read = await bytesOfEntry(session, op, entry, file, cachedBytes);
  if (!('settled' in read)) return failed(read);
  const { bytes } = read;
  Object.assign(entry, read.listed);
  const id = byFileId ? entry.id : frontMatterId(bytes);
  if (!read.settled) {
    // Still being saved: this page's retryable error, under the id its latest bytes carry (the engine keeps the
    // previous version of that page). Without a usable id, it is reported under its path. Never cached.
    const usable = isValidPageId(id) && !safe.leaks(id);
    return failed(errors.stillBeingSaved(file), usable ? id : null);
  }
  // The full credential check of the text (markdownLeaks, CPU-heavy) runs in readPage, for the pages the
  // engine reads; a page it keeps by an unchanged fingerprint was checked when it was read, with the same
  // credentials (the engine keeps nothing acquired with others). The native ID itself is checked here.
  // With file-ID identity the native ID is the Drive file ID (checked by the engine like any listed value).
  const byFrontMatter = !byFileId;
  if (byFrontMatter && isValidPageId(id) && safe.leaks(id)) return failed(errors.credentialInPage(file));
  if (id === null || (byFrontMatter && !isValidPageId(id))) return failed(errors.pageIdInvalid(file));
  // With the item cache, every page is checked here against the CURRENT secrets of the session: a download before
  // it is cached (never a secret-bearing body on disk), and a cache hit too, for the secrets its record does not
  // cover (incremental.ts: the session's new access token and assertion, normally). A page that fails is an error
  // now (no fingerprint), so the engine cannot keep it unread.
  if (await checkedAgainstSecrets(session, stats, entry, bytes, cached)) {
    return failed(errors.credentialInPage(file), id);
  }
  return { nativeId: id, path: entry.path, file, label, revision: entry.revision, bytes, problem: null };
}

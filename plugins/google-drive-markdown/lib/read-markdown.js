// Reading one listed Markdown file during discovery (discovery.js): from the
// engine's item cache when the listing shows exactly the cached content, else
// downloaded and checked against its listed checksum (settle.js); its native
// ID read (front-matter `id`, or the Drive file ID with `identity: "file-id"`).
// Every problem of a file becomes that page's item, never the whole scan's.
import { SourceFailure } from '@foliwake/google-docs/http';
import { frontMatterId, isValidPageId } from 'foliwake/plugin-helpers';

import * as errors from './errors.js';
import { checkPage } from './incremental.js';
import { MAX_PATH } from './policy.js';
import { downloadSettled } from './settle.js';

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('./plugin.js').Session} Session
 * @typedef {import('./tree.js').Entry} Entry
 * @typedef {import('./errors.js').Problem} Problem
 *
 * @typedef {object} PageItem
 * @property {string} nativeId
 * @property {string} path     The `document` (folder-relative).
 * @property {string} file     Drive-folder-relative path (author-facing origin); '' when it must not be shown.
 * @property {string} label    The path as messages show it (shownPath: a placeholder for a secret-bearing name).
 * @property {string | null} revision
 * @property {Uint8Array | null} bytes
 * @property {null | Problem} problem
 * @property {Entry} [doc]  a Google Docs document (`docs: read`): read by readPage, `bytes` stays null
 *
 * @typedef {object} ReadStats  What readMarkdown counts for one scan, and the digest function of check records.
 * @property {number} reused  Markdown files read from the item cache
 * @property {((secret: string) => string) | null} digestOf  null without the item cache
 * @property {{ full: number, incremental: number, unchanged: number }} checks  credential checks by mode (incremental.js)
 */

/**
 * One Markdown file: from the item cache when its listing shows exactly the cached content, else
 * downloaded and checked against its listed checksum; its native ID read. A downloaded file is
 * cached once the full credential check of its text passed; one that fails it is this page's
 * error, so its fingerprint can never confirm it unread.
 * @param {Session} session
 * @param {OperationContext} op
 * @param {Entry} entry
 * @param {number} index
 * @param {ReadStats} stats counts the files read from the cache and the checks; the session's digest function
 * @returns {Promise<PageItem>}
 */
export async function readMarkdown(session, op, entry, index, stats) {
  const { safe, cache, byFileId } = session;
  const label = safe.shownPath(entry.path, entry.id);
  const file = label === safe.drivePath(entry.path) ? label : '';
  // With file-ID identity every problem of a shown file is reported under the file's own native ID.
  const pseudo = file !== '' && file.length <= MAX_PATH ? `file:${entry.path}` : `file:long-path-${index}`;
  const fallback = byFileId && file !== '' ? entry.id : pseudo;
  /** @param {Problem} problem @param {string | null} [nativeId] @returns {PageItem} */
  const failed = (problem, nativeId = null) => ({
    nativeId: nativeId ?? fallback,
    path: entry.path,
    file,
    label,
    revision: entry.revision,
    bytes: null,
    problem,
  });
  if (entry.secretName || file === '') {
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
  if (entry.md5 === null) return failed(errors.pageWithoutChecksum(file));
  if (file.length > MAX_PATH) return failed(errors.pagePathTooLong(MAX_PATH));
  if (entry.size !== null && entry.size > op.limits.maxPageBytes) {
    return failed(errors.pageTooLarge(file, entry.size, op.limits.maxPageBytes));
  }
  const cached = cache === null ? null : await cache.reuse(entry);
  const cachedBytes = cached?.bytes ?? null;
  if (cachedBytes !== null) stats.reused += 1;
  /** @type {Awaited<ReturnType<typeof downloadSettled>>} */
  let read;
  try {
    const fromCache = cachedBytes === null ? null : { settled: true, bytes: cachedBytes, listed: entry };
    read = fromCache ?? (await downloadSettled(session.drive, op, entry, op.limits.maxPageBytes, file, session.settle));
  } catch (error) {
    // A file-specific refusal is this page's error; anything else (access, quota, network) fails the scan.
    if (error instanceof SourceFailure && 'fileTooLarge' in error) {
      return failed({ code: error.code, message: error.message, fix: error.fix });
    }
    throw error;
  }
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
  // cover (incremental.js: the session's new access token and assertion, normally). A page that fails is an error
  // now (no fingerprint), so the engine cannot keep it unread.
  if (cache !== null && stats.digestOf !== null) {
    const check = checkPage(
      new TextDecoder('utf-8').decode(bytes),
      safe.allSecrets(),
      stats.digestOf,
      cached?.meta ?? null,
    );
    stats.checks[check.mode] += 1;
    if (check.leaked) return failed(errors.credentialInPage(file), id);
    // A download is stored with its record; a cache hit only when a full check made a new one (incremental.js).
    if (cached === null || check.record !== null) await cache.store(entry, bytes, check.record);
  }
  return { nativeId: id, path: entry.path, file, label, revision: entry.revision, bytes, problem: null };
}

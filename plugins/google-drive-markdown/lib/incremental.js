// Incremental credential checks of the Markdown pages kept in the item cache (cache.js).
//
// Every scan checks every cached page against the CURRENT secrets of the session, and each session
// has new runtime secrets (its access token, its signed assertion). The full check of 80 pages costs
// seconds of CPU, although only those few secrets are new. So a cache entry records which secrets
// its bytes already passed: keyed digests of them (HMAC-SHA-256 under a random salt kept in the
// cache, 128 bits; never a secret itself), the checker's version (leaks.js CHECKER_VERSION) and the work the
// check spent (assembledFrom's fail-closed budget). A later scan checks only the secrets not
// covered, with the budget the covered ones left.
//
// Equivalence (leaks.js): the full check over a set of secrets is "some secret is found, or their
// total work exceeds the budget", where each secret's verdict and work depend only on the text and
// that secret. Covered secrets passed on these very bytes (the entry's bytes re-hash to its SHA-256)
// with this checker; so checking the others with the budget left gives the full check's verdict.
// When that partial check finds anything (a secret or an exhausted budget), the full check decides,
// as it does when the record is missing, from another checker version, malformed, or over its bound.
// Only a clean full check makes a new record: the digests of the session's secrets, bounded. A clean
// partial check leaves the stored record as it is: what it covers stays covered, and this session's
// new token and assertion are no secrets in the next session (which brings its own), so recording
// them would buy nothing and rewrite every entry in every sync.
import { createHmac } from 'node:crypto';

import { CHECKER_VERSION, SCAN_WORK, markdownLeaks } from './leaks.js';

/** The most secret digests a record holds; a session with more checks every page in full. */
export const MAX_DIGESTS = 100;
const DIGEST = /^[0-9a-f]{32}$/;

/**
 * The record of a page's credential check, kept with its cache entry.
 * @typedef {{ checker: string, checkedWith: string, checkWork: number }} CheckRecord
 *
 * @typedef {object} PageCheck
 * @property {boolean} leaked  the page carries a secret (or the budget ran out: fail closed)
 * @property {CheckRecord | null} record  a new record to keep with the entry; null: none (the stored one stays, or a leaked page)
 * @property {'full' | 'incremental' | 'unchanged'} mode  how much was checked: every secret, the new ones, none
 */

/**
 * The digest of a secret under `salt`: the first 128 bits of HMAC-SHA-256 (hex; a record of MAX_DIGESTS
 * of them stays within the item cache's 4 KiB of metadata).
 * @param {Uint8Array} salt
 * @param {string} secret
 */
export function secretDigest(salt, secret) {
  return createHmac('sha256', salt).update(secret, 'utf8').digest('hex').slice(0, 32);
}

/**
 * A record's covered digests and spent work, or null when it cannot be used (absent, another checker
 * version, malformed or over its bound).
 * @param {Readonly<Record<string, string | number | null>> | null} meta
 * @returns {{ digests: Set<string>, work: number } | null}
 */
function coveredBy(meta) {
  if (meta === null || meta.checker !== CHECKER_VERSION || typeof meta.checkedWith !== 'string') return null;
  const work = meta.checkWork;
  if (typeof work !== 'number' || !Number.isSafeInteger(work) || work < 0 || work > SCAN_WORK) return null;
  const digests = meta.checkedWith === '' ? [] : meta.checkedWith.split(',');
  if (digests.length > MAX_DIGESTS || !digests.every((d) => DIGEST.test(d))) return null;
  return { digests: new Set(digests), work };
}

/**
 * The record of a clean check of every secret in `digests` that spent `work`, or null over the bound.
 * @param {readonly string[]} digests
 * @param {number} work
 * @returns {CheckRecord | null}
 */
function recordOf(digests, work) {
  const unique = [...new Set(digests)].sort();
  return unique.length > MAX_DIGESTS
    ? null
    : { checker: CHECKER_VERSION, checkedWith: unique.join(','), checkWork: work };
}

/**
 * Checks a page against the current `secrets`: only those its cache record does not cover, else in full.
 * @param {string} text the page (UTF-8 decoded)
 * @param {readonly string[]} secrets every secret of the session now
 * @param {(secret: string) => string} digestOf secretDigest under the cache's salt
 * @param {Readonly<Record<string, string | number | null>> | null} meta the entry's metadata (null: a download)
 * @returns {PageCheck}
 */
export function checkPage(text, secrets, digestOf, meta) {
  const digests = secrets.map(digestOf);
  const covered = coveredBy(meta);
  const pending =
    covered === null ? secrets : secrets.filter((_, i) => !covered.digests.has(/** @type {string} */ (digests[i])));
  // Nothing covered (another salt, every secret new): the full check, with the whole budget.
  if (covered !== null && pending.length < secrets.length) {
    const budget = { work: SCAN_WORK - covered.work };
    if (!markdownLeaks(text, pending, budget)) {
      return { leaked: false, record: null, mode: pending.length === 0 ? 'unchanged' : 'incremental' };
    }
    // A secret found, or the budget left by the covered secrets spent: the full check decides.
  }
  const budget = { work: SCAN_WORK };
  const leaked = markdownLeaks(text, secrets, budget);
  return { leaked, record: leaked ? null : recordOf(digests, SCAN_WORK - budget.work), mode: 'full' };
}

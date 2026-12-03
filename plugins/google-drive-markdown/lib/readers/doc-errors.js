// The failure texts of Google Docs documents in a google-drive-markdown folder (`docs: read`), one function
// per case. Like errors.js, callers pass names and labels already formatted for showing (safe-text.js).
import { SourceFailure } from '@foliwake/google-docs/http';

/** @typedef {import('../errors.js').Problem} Problem */

/** @param {string} label @returns {Problem} */
export const secretDocName = (label) => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${label}: its name contains a credential value of this source; it is not read`,
  fix: 'Rename the document and rotate the credential.',
});

/** @param {number} max @returns {Problem} */
export const docPathTooLong = (max) => ({
  code: 'SOURCE_LIMIT_EXCEEDED',
  message: `the Drive path of a Google Docs document is longer than ${max} characters`,
  fix: 'Use shorter folder or document names.',
});

/** @param {string} label @returns {Problem} */
export const docWithoutVersion = (label) => ({
  code: 'SOURCE_UNAVAILABLE',
  message: `${label}: Drive listed it without a version, so a read cannot be checked against the listing`,
  fix: 'Sync again.',
  retryable: true,
});

/**
 * A document and a Markdown file (or two documents) claim one page file: an error of every claimant.
 * @param {string} path the shown page file @param {string[]} claimants each shown with its kind and time
 * @returns {Problem}
 */
export const pathClaimed = (path, claimants) => ({
  code: 'CONTENT_PATH_DUPLICATE',
  message: `${claimants.join(' and ')} claim the same page file ${path}; neither is read (no silent winner)`,
  fix:
    'Keep one of them in this folder: when the document replaces the Markdown file, move the Markdown file to an ' +
    'archive folder outside the source (foliwake drive to-docs --commit does this); otherwise rename one of them.',
});

/** @param {string} label @param {string | null} listed @param {string | null} read */
export const docChanged = (label, listed, read) =>
  new SourceFailure(
    'SOURCE_CHANGED',
    `${label} changed after it was listed (Drive version ${listed ?? 'none'} → ${read ?? 'none'})`,
    { retryable: true, fix: 'Sync again.' },
  );

/** @param {string} label */
export const docChangedWhileRead = (label) =>
  new SourceFailure('SOURCE_CHANGED', `${label} changed while it was read`, { retryable: true, fix: 'Sync again.' });

/** @param {string} label */
export const docGone = (label) =>
  new SourceFailure('SOURCE_CHANGED', `${label} is no longer readable (deleted, trashed or no longer shared)`, {
    retryable: true,
    fix: 'Sync again; if the document was removed on purpose, the next sync no longer lists it.',
  });

/** @param {string} label */
export const docAnsweredForOther = (label) =>
  new SourceFailure('SOURCE_UNAVAILABLE', `${label}: Google Docs answered for another document`, { retryable: true });

/** @param {string} label @param {number} count */
export const docTabs = (label, count) =>
  new SourceFailure('SOURCE_UNSUPPORTED', `${label} has ${count} tabs; a page is one document with one tab`, {
    fix: 'Keep one tab: move the other tabs into documents of their own (one document per language: ru, en, ka).',
  });

/** @param {string} label @param {number} bytes @param {number} limit */
export const docTooLarge = (label, bytes, limit) =>
  new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${label} converts to ${bytes} bytes of Markdown (limit ${limit})`, {
    fix: 'Split the document.',
  });

/** @param {string} label */
export const docCredential = (label) =>
  new SourceFailure('SOURCE_INVALID_OUTPUT', `${label} contains a credential value of this source`, {
    fix: 'Remove the secret from the document and rotate the credential.',
  });

/** @param {string} label */
export const docTemporaryUrl = (label) =>
  new SourceFailure('SOURCE_INVALID_OUTPUT', `${label} contains a temporary Google access URL in its text`, {
    fix: 'Remove the URL from the document text; insert images as images.',
  });

/** @param {string} label @param {string} message @param {number} more */
export const docConversion = (label, message, more) =>
  `${label}: ${message}${more > 0 ? ` (and ${more} more problem(s) in this document)` : ''}`;

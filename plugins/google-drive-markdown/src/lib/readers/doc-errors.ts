// The failure texts of Google Docs documents in a google-drive-markdown folder (`docs: read`), one function
// per case. Like errors.ts, callers pass names and labels already formatted for showing (safe-text.ts).
import { SourceFailure } from '@foliwake/google-docs/http';

import type { Problem } from '../errors.js';

export const secretDocName = (label: string): Problem => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${label}: its name contains a credential value of this source; it is not read`,
  fix: 'Rename the document and rotate the credential.',
});

export const docPathTooLong = (max: number): Problem => ({
  code: 'SOURCE_LIMIT_EXCEEDED',
  message: `the Drive path of a Google Docs document is longer than ${max} characters`,
  fix: 'Use shorter folder or document names.',
});

export const docWithoutVersion = (label: string): Problem => ({
  code: 'SOURCE_UNAVAILABLE',
  message: `${label}: Drive listed it without a version, so a read cannot be checked against the listing`,
  fix: 'Sync again.',
  retryable: true,
});

/**
 * A document and a Markdown file (or two documents) claim one page file: an error of every claimant.
 * `path`: the shown page file; `claimants`: each shown with its kind and time.
 */
export const pathClaimed = (path: string, claimants: string[]): Problem => ({
  code: 'CONTENT_PATH_DUPLICATE',
  message: `${claimants.join(' and ')} claim the same page file ${path}; neither is read (no silent winner)`,
  fix:
    'Keep one of them in this folder: when the document replaces the Markdown file, move the Markdown file to an ' +
    'archive folder outside the source (foliwake drive to-docs --commit does this); otherwise rename one of them.',
});

export const docChanged = (label: string, listed: string | null, read: string | null) =>
  new SourceFailure(
    'SOURCE_CHANGED',
    `${label} changed after it was listed (Drive version ${listed ?? 'none'} → ${read ?? 'none'})`,
    { retryable: true, fix: 'Sync again.' },
  );

export const docChangedWhileRead = (label: string) =>
  new SourceFailure('SOURCE_CHANGED', `${label} changed while it was read`, { retryable: true, fix: 'Sync again.' });

export const docGone = (label: string) =>
  new SourceFailure('SOURCE_CHANGED', `${label} is no longer readable (deleted, trashed or no longer shared)`, {
    retryable: true,
    fix: 'Sync again; if the document was removed on purpose, the next sync no longer lists it.',
  });

export const docAnsweredForOther = (label: string) =>
  new SourceFailure('SOURCE_UNAVAILABLE', `${label}: Google Docs answered for another document`, { retryable: true });

export const docTabs = (label: string, count: number) =>
  new SourceFailure('SOURCE_UNSUPPORTED', `${label} has ${count} tabs; a page is one document with one tab`, {
    fix: 'Keep one tab: move the other tabs into documents of their own (one document per language: ru, en, ka).',
  });

export const docTooLarge = (label: string, bytes: number, limit: number) =>
  new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${label} converts to ${bytes} bytes of Markdown (limit ${limit})`, {
    fix: 'Split the document.',
  });

export const docCredential = (label: string) =>
  new SourceFailure('SOURCE_INVALID_OUTPUT', `${label} contains a credential value of this source`, {
    fix: 'Remove the secret from the document and rotate the credential.',
  });

export const docTemporaryUrl = (label: string) =>
  new SourceFailure('SOURCE_INVALID_OUTPUT', `${label} contains a temporary Google access URL in its text`, {
    fix: 'Remove the URL from the document text; insert images as images.',
  });

export const docConversion = (label: string, message: string, more: number) =>
  `${label}: ${message}${more > 0 ? ` (and ${more} more problem(s) in this document)` : ''}`;

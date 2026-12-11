// The failure and warning texts of google-drive-markdown, one function per case. Callers pass names and paths
// already formatted for showing; the texts are part of the connector's contract (details below).

/*
 * Callers pass names and paths ALREADY formatted for showing (safe-text.ts
 * shownPath / shownText; `target`, `label` and `file` are built from them), so
 * no function here sees a raw Drive name. A function returns either a
 * SourceFailure to throw or a Problem (code, message, fix) the caller reports.
 * The texts are part of the connector's contract (tests and documentation
 * quote them): change them deliberately, not in passing.
 */
import { SourceFailure } from '@foliwake/google-docs/http';

import { STILL_SAVING_FIX, stillSaving } from './settle.js';

export type Problem = { code: string; message: string; fix: string | null; retryable?: boolean };

const ROTATE = 'Remove the secret from the file and rotate the credential.';

/** A listed file without a content checksum, as messages name it. */
const noChecksum = (file: string) =>
  `Drive reports no content checksum (md5Checksum) for ${file}; its bytes cannot be verified against the listing`;

// --- configuration and the root folder ------------------------------------------------------------

/** The subfolder setting carries credential material (it is part of the stored binding). */
export const subfolderSecret = () =>
  new SourceFailure('SOURCE_CONFIG_INVALID', 'settings.subfolder contains credential material of this source', {
    fix: 'Use another folder name and rotate the credential.',
  });

/** `shown`: the walked part of the subfolder (shownText). */
export const subfolderMissing = (shown: string, folderId: string) =>
  new SourceFailure('SOURCE_CONFIG_INVALID', `the subfolder ${shown} does not exist in Drive folder ${folderId}`, {
    fix: 'Correct settings.subfolder (names are case-sensitive) or create the folder.',
  });

/** `shown`: the walked part of the subfolder (shownText). */
export const subfolderAmbiguous = (count: number, shown: string, folderId: string) =>
  new SourceFailure(
    'SOURCE_UNSUPPORTED',
    `Drive folder ${folderId} contains ${count} folders named ${shown}; the subfolder is ambiguous`,
    { fix: 'Rename or remove the extra folders (Drive allows equal names; Foliwake needs one).' },
  );

export const folderTooLarge = (max: number) =>
  new SourceFailure('SOURCE_LIMIT_EXCEEDED', `a folder holds more than ${max} items`, { fix: 'Split the folder.' });

/** `fields`: the settings fields with problems, joined. */
export const settingsInvalid = (fields: string) =>
  new SourceFailure('SOURCE_CONFIG_INVALID', `google-drive-markdown: invalid settings (${fields})`);

export const folderEmpty = (target: string) => `${target} exists but is empty`;

export const folderWithoutMarkdown = (target: string) => `${target} holds no Markdown (.md) files`;

// --- engine protocol ------------------------------------------------------------------------------

export const unknownScan = () => new SourceFailure('SOURCE_INVALID_OUTPUT', 'google-drive-markdown: unknown scan');

export const invalidCursor = () => new SourceFailure('SOURCE_INVALID_OUTPUT', 'invalid listItems cursor');

export const cancelled = (): Problem => ({
  code: 'SOURCE_CANCELLED',
  message: 'the operation was cancelled',
  fix: null,
  retryable: true,
});

export const unknownMediaHandle = (): Problem => ({
  code: 'SOURCE_INVALID_OUTPUT',
  message: 'unknown media handle',
  fix: null,
});

// --- Markdown files ---------------------------------------------------------------------------------

export const secretFileName = (label: string): Problem => ({
  code: 'SOURCE_INVALID_OUTPUT',
  message: `${label}: a Markdown file name contains a credential value of this source`,
  fix: 'Rename the file and rotate the credential.',
});

export const pageWithoutChecksum = (file: string): Problem => ({
  code: 'SOURCE_UNSUPPORTED',
  message: noChecksum(file),
  fix: 'Upload the file again (for example save it once more with Drive for desktop) and sync again.',
});

export const pagePathTooLong = (max: number): Problem => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `a Markdown file path is longer than ${max} characters`,
  fix: 'Use a shorter path.',
});

export const pageTooLarge = (file: string, size: number, limit: number): Problem => ({
  code: 'SOURCE_LIMIT_EXCEEDED',
  message: `${file} has ${size} bytes (limit ${limit})`,
  fix: 'Split the page into smaller pages.',
});

export const stillBeingSaved = (file: string): Problem => ({
  code: 'SOURCE_CHANGED',
  message: stillSaving(file),
  fix: STILL_SAVING_FIX,
  retryable: true,
});

export const credentialInPage = (file: string): Problem => ({
  code: 'SOURCE_INVALID_OUTPUT',
  message: `${file} contains a credential value of this source`,
  fix: ROTATE,
});

export const pageIdInvalid = (file: string): Problem => ({
  code: 'CONTENT_ID_INVALID',
  message: `${file} has no valid front-matter \`id\`; the id is the page's stable identity`,
  fix: 'Add an `id:` line with lowercase letters, digits and hyphens.',
});

/** `line`: the ignored line as shown. */
export const pageIdIgnored = (label: string, line: string, pageId: string): Problem => ({
  code: 'CONTENT_ID_IGNORED',
  message:
    `${label}: ${line} is not used: ` +
    `this source identifies pages by their Drive file (identity: file-id); the page id is ${pageId}`,
  fix: 'Remove the `id:` line from the front matter.',
});

export const pageMissing = (target: string): Problem => ({
  code: 'SOURCE_ITEM_MISSING',
  message: `no Markdown file with that id is in ${target}`,
  fix: null,
});

export const pageIdDuplicate = (nativeId: string, labels: string[]): Problem => ({
  code: 'CONTENT_ID_DUPLICATE',
  message: `page id ${JSON.stringify(nativeId)} is used by ${labels.join(', ')}`,
  fix: 'Give each page a unique `id`.',
});

export const pageNotRead = (label: string): Problem => ({
  code: 'SOURCE_UNAVAILABLE',
  message: `${label} was not read`,
  fix: null,
});

export const revisionChanged = (label: string, expected: string, read: string | null): Problem => ({
  code: 'SOURCE_CHANGED',
  message: `${label} was listed as ${expected}, this scan read ${read}`,
  fix: 'Sync again.',
  retryable: true,
});

export const pageIdNotMapped = (label: string, pageId: string, error: unknown): Problem => ({
  code: 'CONTENT_ID_INVALID',
  message: `${label}: the front-matter id cannot be mapped to page id ${pageId} (${reasonOf(error)})`,
  fix: null,
});

/** The message of an error, or 'error'. */
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : 'error');

export const imagePathTooLong = (label: string, max: number): Problem => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${label} references an image path longer than ${max} characters`,
  fix: 'Use a shorter image path.',
});

// --- images -------------------------------------------------------------------------------------------

export const imageThroughShortcut = (file: string, shortcut: string): Problem => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${file} goes through the Drive shortcut ${shortcut}; shortcuts are not followed`,
  fix: 'Reference the image at its real location.',
});

export const imageParentNotFolder = (file: string, parent: string): Problem => ({
  code: 'CONTENT_IMAGE_NOT_FOUND',
  message: `${file} does not exist (${parent} is not a folder)`,
  fix: 'Correct the image reference.',
});

export const imageHidden = (file: string): Problem => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${file} is excluded by the connector policy: a file or folder name starting with "." is not read`,
  fix: 'Move the image to a path without a name that starts with ".".',
});

/** `near`: a listed path that differs only in case (shownPath), or null. */
export const imageNotFound = (file: string, near: string | null): Problem => ({
  code: 'CONTENT_IMAGE_NOT_FOUND',
  message: `${file} does not exist in the Drive folder (names are case-sensitive)`,
  fix:
    near === null
      ? 'Add the image to the folder or correct the reference.'
      : `Did you mean ${near}? Names are case-sensitive.`,
});

export const imageIsShortcut = (file: string): Problem => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${file} is a Drive shortcut; shortcuts are not followed`,
  fix: 'Put the image itself into the folder.',
});

export const imageIsFolder = (file: string): Problem => ({
  code: 'CONTENT_IMAGE_NOT_FOUND',
  message: `${file} is a folder, not an image`,
  fix: 'Correct the image reference.',
});

/** `extensions`: the supported ones, named in the fix (null: no fix). */
export const imageType = (file: string, extensions: string[] | null): Problem => ({
  code: 'CONTENT_IMAGE_TYPE',
  message: `${file} is not a supported image type`,
  fix: extensions === null ? null : `Use one of: ${extensions.join(', ')}.`,
});

export const imageWithoutChecksum = (file: string): Problem => ({
  code: 'SOURCE_UNSUPPORTED',
  message: noChecksum(file),
  fix: 'Upload the image again and sync again.',
});

export const imageTooLarge = (file: string, size: number, limit: number): Problem => ({
  code: 'SOURCE_LIMIT_EXCEEDED',
  message: `${file} has ${size} bytes (limit ${limit})`,
  fix: 'Use a smaller image.',
});

/** An image whose bytes never matched its listing in this scan. */
export const imageStillBeingSaved = (file: string) =>
  new SourceFailure('SOURCE_CHANGED', stillSaving(file), { retryable: true, fix: STILL_SAVING_FIX });

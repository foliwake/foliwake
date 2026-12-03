// The failure and warning texts of google-drive-markdown, one function per case.
//
// Callers pass names and paths ALREADY formatted for showing (safe-text.js
// shownPath / shownText; `target`, `label` and `file` are built from them), so
// no function here sees a raw Drive name. A function returns either a
// SourceFailure to throw or a Problem (code, message, fix) the caller reports.
// The texts are part of the connector's contract (tests and documentation
// quote them): change them deliberately, not in passing.
import { SourceFailure } from '@foliwake/google-docs/http';

import { STILL_SAVING_FIX, stillSaving } from './settle.js';

/** @typedef {{ code: string, message: string, fix: string | null, retryable?: boolean }} Problem */

const ROTATE = 'Remove the secret from the file and rotate the credential.';

// --- configuration and the root folder ------------------------------------------------------------

/** The subfolder setting carries credential material (it is part of the stored binding). */
export const subfolderSecret = () =>
  new SourceFailure('SOURCE_CONFIG_INVALID', 'settings.subfolder contains credential material of this source', {
    fix: 'Use another folder name and rotate the credential.',
  });

/** @param {string} shown the walked part of the subfolder (shownText) @param {string} folderId */
export const subfolderMissing = (shown, folderId) =>
  new SourceFailure('SOURCE_CONFIG_INVALID', `the subfolder ${shown} does not exist in Drive folder ${folderId}`, {
    fix: 'Correct settings.subfolder (names are case-sensitive) or create the folder.',
  });

/** @param {number} count @param {string} shown the walked part of the subfolder (shownText) @param {string} folderId */
export const subfolderAmbiguous = (count, shown, folderId) =>
  new SourceFailure(
    'SOURCE_UNSUPPORTED',
    `Drive folder ${folderId} contains ${count} folders named ${shown}; the subfolder is ambiguous`,
    { fix: 'Rename or remove the extra folders (Drive allows equal names; Foliwake needs one).' },
  );

/** @param {number} max */
export const folderTooLarge = (max) =>
  new SourceFailure('SOURCE_LIMIT_EXCEEDED', `a folder holds more than ${max} items`, { fix: 'Split the folder.' });

/** @param {string} fields the settings fields with problems, joined */
export const settingsInvalid = (fields) =>
  new SourceFailure('SOURCE_CONFIG_INVALID', `google-drive-markdown: invalid settings (${fields})`);

/** @param {string} target */
export const folderEmpty = (target) => `${target} exists but is empty`;

/** @param {string} target */
export const folderWithoutMarkdown = (target) => `${target} holds no Markdown (.md) files`;

// --- engine protocol ------------------------------------------------------------------------------

export const unknownScan = () => new SourceFailure('SOURCE_INVALID_OUTPUT', 'google-drive-markdown: unknown scan');

export const invalidCursor = () => new SourceFailure('SOURCE_INVALID_OUTPUT', 'invalid listItems cursor');

/** @returns {Problem} */
export const cancelled = () => ({
  code: 'SOURCE_CANCELLED',
  message: 'the operation was cancelled',
  fix: null,
  retryable: true,
});

/** @returns {Problem} */
export const unknownMediaHandle = () => ({ code: 'SOURCE_INVALID_OUTPUT', message: 'unknown media handle', fix: null });

// --- Markdown files ---------------------------------------------------------------------------------

/** @param {string} label @returns {Problem} */
export const secretFileName = (label) => ({
  code: 'SOURCE_INVALID_OUTPUT',
  message: `${label}: a Markdown file name contains a credential value of this source`,
  fix: 'Rename the file and rotate the credential.',
});

/** @param {string} file @returns {Problem} */
export const pageWithoutChecksum = (file) => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `Drive reports no content checksum (md5Checksum) for ${file}; its bytes cannot be verified against the listing`,
  fix: 'Upload the file again (for example save it once more with Drive for desktop) and sync again.',
});

/** @param {number} max @returns {Problem} */
export const pagePathTooLong = (max) => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `a Markdown file path is longer than ${max} characters`,
  fix: 'Use a shorter path.',
});

/** @param {string} file @param {number} size @param {number} limit @returns {Problem} */
export const pageTooLarge = (file, size, limit) => ({
  code: 'SOURCE_LIMIT_EXCEEDED',
  message: `${file} has ${size} bytes (limit ${limit})`,
  fix: 'Split the page into smaller pages.',
});

/** @param {string} file @returns {Problem} */
export const stillBeingSaved = (file) => ({
  code: 'SOURCE_CHANGED',
  message: stillSaving(file),
  fix: STILL_SAVING_FIX,
  retryable: true,
});

/** @param {string} file @returns {Problem} */
export const credentialInPage = (file) => ({
  code: 'SOURCE_INVALID_OUTPUT',
  message: `${file} contains a credential value of this source`,
  fix: ROTATE,
});

/** @param {string} file @returns {Problem} */
export const pageIdInvalid = (file) => ({
  code: 'CONTENT_ID_INVALID',
  message: `${file} has no valid front-matter \`id\`; the id is the page's stable identity`,
  fix: 'Add an `id:` line with lowercase letters, digits and hyphens.',
});

/** @param {string} label @param {string} line the ignored line as shown @param {string} pageId @returns {Problem} */
export const pageIdIgnored = (label, line, pageId) => ({
  code: 'CONTENT_ID_IGNORED',
  message: `${label}: ${line} is not used: this source identifies pages by their Drive file (identity: file-id); the page id is ${pageId}`,
  fix: 'Remove the `id:` line from the front matter.',
});

/** @param {string} target @returns {Problem} */
export const pageMissing = (target) => ({
  code: 'SOURCE_ITEM_MISSING',
  message: `no Markdown file with that id is in ${target}`,
  fix: null,
});

/** @param {string} nativeId @param {string[]} labels @returns {Problem} */
export const pageIdDuplicate = (nativeId, labels) => ({
  code: 'CONTENT_ID_DUPLICATE',
  message: `page id ${JSON.stringify(nativeId)} is used by ${labels.join(', ')}`,
  fix: 'Give each page a unique `id`.',
});

/** @param {string} label @returns {Problem} */
export const pageNotRead = (label) => ({ code: 'SOURCE_UNAVAILABLE', message: `${label} was not read`, fix: null });

/** @param {string} label @param {string} expected @param {string | null} read @returns {Problem} */
export const revisionChanged = (label, expected, read) => ({
  code: 'SOURCE_CHANGED',
  message: `${label} was listed as ${expected}, this scan read ${read}`,
  fix: 'Sync again.',
  retryable: true,
});

/** @param {string} label @param {string} pageId @param {unknown} error @returns {Problem} */
export const pageIdNotMapped = (label, pageId, error) => ({
  code: 'CONTENT_ID_INVALID',
  message: `${label}: the front-matter id cannot be mapped to page id ${pageId} (${error instanceof Error ? error.message : 'error'})`,
  fix: null,
});

/** @param {string} label @param {number} max @returns {Problem} */
export const imagePathTooLong = (label, max) => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${label} references an image path longer than ${max} characters`,
  fix: 'Use a shorter image path.',
});

// --- images -------------------------------------------------------------------------------------------

/** @param {string} file @param {string} shortcut @returns {Problem} */
export const imageThroughShortcut = (file, shortcut) => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${file} goes through the Drive shortcut ${shortcut}; shortcuts are not followed`,
  fix: 'Reference the image at its real location.',
});

/** @param {string} file @param {string} parent @returns {Problem} */
export const imageParentNotFolder = (file, parent) => ({
  code: 'CONTENT_IMAGE_NOT_FOUND',
  message: `${file} does not exist (${parent} is not a folder)`,
  fix: 'Correct the image reference.',
});

/** @param {string} file @returns {Problem} */
export const imageHidden = (file) => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${file} is excluded by the connector policy: a file or folder name starting with "." is not read`,
  fix: 'Move the image to a path without a name that starts with ".".',
});

/** @param {string} file @param {string | null} near a listed path that differs only in case (shownPath), or null @returns {Problem} */
export const imageNotFound = (file, near) => ({
  code: 'CONTENT_IMAGE_NOT_FOUND',
  message: `${file} does not exist in the Drive folder (names are case-sensitive)`,
  fix:
    near === null
      ? 'Add the image to the folder or correct the reference.'
      : `Did you mean ${near}? Names are case-sensitive.`,
});

/** @param {string} file @returns {Problem} */
export const imageIsShortcut = (file) => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${file} is a Drive shortcut; shortcuts are not followed`,
  fix: 'Put the image itself into the folder.',
});

/** @param {string} file @returns {Problem} */
export const imageIsFolder = (file) => ({
  code: 'CONTENT_IMAGE_NOT_FOUND',
  message: `${file} is a folder, not an image`,
  fix: 'Correct the image reference.',
});

/** @param {string} file @param {string[] | null} extensions the supported ones, named in the fix (null: no fix) @returns {Problem} */
export const imageType = (file, extensions) => ({
  code: 'CONTENT_IMAGE_TYPE',
  message: `${file} is not a supported image type`,
  fix: extensions === null ? null : `Use one of: ${extensions.join(', ')}.`,
});

/** @param {string} file @returns {Problem} */
export const imageWithoutChecksum = (file) => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `Drive reports no content checksum (md5Checksum) for ${file}; its bytes cannot be verified against the listing`,
  fix: 'Upload the image again and sync again.',
});

/** @param {string} file @param {number} size @param {number} limit @returns {Problem} */
export const imageTooLarge = (file, size, limit) => ({
  code: 'SOURCE_LIMIT_EXCEEDED',
  message: `${file} has ${size} bytes (limit ${limit})`,
  fix: 'Use a smaller image.',
});

/** An image whose bytes never matched its listing in this scan. @param {string} file */
export const imageStillBeingSaved = (file) =>
  new SourceFailure('SOURCE_CHANGED', stillSaving(file), { retryable: true, fix: STILL_SAVING_FIX });

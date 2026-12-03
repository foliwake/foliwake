// Drive requests of a google-drive-markdown session that are not part of the
// tree listing (tree.js): the children of one folder, and the root folder the
// pages live in (the configured folder, or its subfolder).
import { FOLDER_MIME } from '@foliwake/google-docs/drive';

import * as errors from './errors.js';
import { CHILD_FIELDS, MAX_ENTRIES } from './tree.js';

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('./plugin.js').Session} Session
 * @typedef {Session['drive']} DriveClient
 */

const FOLDER_FIELDS = 'id,name,mimeType,trashed,driveId';
const PAGE_SIZE = 1000; // Drive's maximum for files.list

/**
 * Every child of a folder (all files.list pages).
 * @param {DriveClient} drive
 * @param {OperationContext} op
 * @param {{ id: string, driveId: string | null }} folder
 */
export async function children(drive, op, folder) {
  /** @type {Array<Record<string, any>>} */
  const all = [];
  let pageToken = null;
  do {
    const page = await drive.listChildren(op, folder, pageToken, { fields: CHILD_FIELDS, pageSize: PAGE_SIZE });
    all.push(...page.files.filter((f) => f.trashed !== true));
    if (all.length > MAX_ENTRIES) throw errors.folderTooLarge(MAX_ENTRIES);
    pageToken = page.next;
  } while (pageToken !== null);
  return all;
}

/**
 * The folder the pages live in: the configured folder, or its subfolder (each segment one folder of that name).
 * @param {Session} session
 * @param {OperationContext} op
 */
export async function rootFolder({ drive, settings, safe }, op) {
  let folder = await drive.openFolder(op, settings.folderId, FOLDER_FIELDS);
  const walked = [];
  for (const segment of settings.subfolder === '' ? [] : settings.subfolder.split('/')) {
    const matches = (await children(drive, op, folder)).filter((f) => f.name === segment && f.mimeType === FOLDER_MIME);
    walked.push(segment);
    if (matches.length === 0) throw errors.subfolderMissing(safe.shownText(walked.join('/')), settings.folderId);
    if (matches.length > 1) {
      throw errors.subfolderAmbiguous(matches.length, safe.shownText(walked.join('/')), settings.folderId);
    }
    const [match] = matches;
    folder = { id: String(match?.id), driveId: folder.driveId };
  }
  return folder;
}

// Drive files.list requests: the query for the children of folders, the request URL (corpus, fields, page
// size and token), the checked answer page, and the batches of folders that keep each URL short enough.
import { DRIVE_FILES, DRIVE_ID } from './drive-constants.js';
import { isRecord } from './json.js';
import { SourceFailure } from './source-failure.js';

/**
 * The longest files.list URL listParents sends, page token included. Drive documents no limit
 * for `q` or the number of OR terms; Google front ends accept URLs of about 8 KiB, so this stays
 * well below (and a rejected query is split again by the caller).
 */
export const MAX_LIST_URL = 6000;
/** Room kept in MAX_LIST_URL for a nextPageToken (Drive's tokens are a few hundred characters at most). */
const PAGE_TOKEN_ROOM = 1000;

/** The fields of each listed file and the page size of a files.list request. */
export interface ListOptions {
  fields: string;
  pageSize: number;
}

/** One page of a files.list answer: its files with an ID and the next page token. */
export interface ListPage {
  files: Array<Record<string, any>>;
  next: string | null;
}

/** The failure for a folder ID that is not a Drive ID. */
export const unexpectedFolderId = () =>
  new SourceFailure('SOURCE_UNAVAILABLE', 'Drive returned a folder ID of an unexpected form', { retryable: false });

/** The files.list query for the children of `folderIds`. */
export function parentsQuery(folderIds: readonly string[]): string {
  if (!folderIds.every((id) => DRIVE_ID.test(id))) {
    throw unexpectedFolderId();
  }
  return `trashed = false and (${folderIds.map((id) => `'${id}' in parents`).join(' or ')})`;
}

/**
 * A files.list URL: the query, the fields of each file, the corpus (`corpora=drive` and the
 * driveId for a shared drive; `corpora=user` for My Drive, also a folder shared from another
 * account's My Drive), the page size and token.
 */
export function listUrl(q: string, driveId: string | null, pageToken: string | null, options: ListOptions): string {
  const fields = `nextPageToken,incompleteSearch,files(${options.fields})`;
  const params = new URLSearchParams({
    q,
    fields,
    pageSize: String(options.pageSize),
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  if (driveId) {
    params.set('corpora', 'drive');
    params.set('driveId', driveId);
  } else params.set('corpora', 'user');
  if (pageToken !== null) params.set('pageToken', pageToken);
  return `${DRIVE_FILES}?${params}`;
}

/** A files.list answer: its files with an ID and the next page token; an incomplete search is refused. */
export function listPage(json: unknown): ListPage {
  if (!isRecord(json) || !Array.isArray(json.files)) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', 'Drive folder listing: unexpected answer', { retryable: true });
  }
  if (json.incompleteSearch === true) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', 'Drive reported an incomplete folder listing', {
      retryable: true,
      fix: 'Sync again.',
    });
  }
  const next = typeof json.nextPageToken === 'string' && json.nextPageToken !== '' ? json.nextPageToken : null;
  return { files: json.files.filter((f: unknown) => isRecord(f) && typeof f.id === 'string'), next };
}

/**
 * `folderIds` in batches for listParents, in order: each batch's URL (with room for a page token)
 * at most `maxUrl` characters. A folder ID alone always makes a batch.
 */
export function parentBatches(
  folderIds: readonly string[],
  driveId: string | null,
  options: ListOptions,
  maxUrl: number = MAX_LIST_URL,
): string[][] {
  // URL length of a batch: the URL of an empty term list plus each term, encoded as URLSearchParams
  // encodes the query (" or " between terms), so a batch is measured once, not rebuilt per folder.
  const encoded = (text: string) => new URLSearchParams({ q: text }).toString().length - 2;
  const base = listUrl(parentsQuery([]), driveId, null, options).length + PAGE_TOKEN_ROOM;
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = base;
  for (const id of folderIds) {
    const term =
      encoded(parentsQuery([id]).slice('trashed = false and ('.length, -1)) + (batch.length > 0 ? encoded(' or ') : 0);
    if (batch.length > 0 && length + term > maxUrl) {
      batches.push(batch);
      batch = [];
      length = base;
      length += term - encoded(' or ');
    } else length += term;
    batch.push(id);
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

// Read-only Google Drive v3 access shared by the Google connectors (`@foliwake/google-docs/drive`): authorized
// GETs with one token refresh on a 401, file metadata, folder checks, folder listings and bounded downloads.
// Every request goes through approvedFetch; the shape is deliberately small so a later transport/format split
// can move it into its own package unchanged.
import type { OperationContext } from 'foliwake/plugin-api';

import { approvedFetch } from './approved-fetch.js';
import { DRIVE_FILES, DRIVE_ID, FOLDER_MIME } from './drive-constants.js';
import { download } from './drive-download.js';
import type { DownloadOptions } from './drive-download.js';
import { listPage, listUrl, parentsQuery, unexpectedFolderId } from './drive-listing.js';
import type { ListOptions, ListPage } from './drive-listing.js';
import { failureFor } from './http.js';
import type { FailureTexts } from './http.js';
import { isRecord, readJson } from './json.js';
import { SourceFailure } from './source-failure.js';

export { DOC_MIME, DRIVE_FILES, DRIVE_ID, FOLDER_MIME, GOOGLE_APPS_PREFIX, SHORTCUT_MIME } from './drive-constants.js';
export { MAX_LIST_URL, parentBatches } from './drive-listing.js';
export type { ListOptions, ListPage } from './drive-listing.js';
export type { DownloadOptions } from './drive-download.js';

/** HTTP statuses with which Google refuses a query itself (malformed, too long), not access to it. */
const QUERY_REJECTED = [400, 413, 414];

/** What createTokenProvider (auth.ts) returns. */
export interface TokenSource {
  get: (op: OperationContext) => Promise<string>;
  invalidate: () => void;
}

/** getJson options: whether a 404 is null, the failure texts, and the request kind for the engine's timings. */
export interface GetJsonOptions extends FailureTexts {
  allow404?: boolean;
  metric?: string;
}

/** A Drive folder: its ID and its shared drive (null: My Drive). */
export interface DriveFolder {
  id: string;
  driveId: string | null;
}

/** The FailureTexts of getJson options (only the ones that are set). */
function failureTexts(options: GetJsonOptions): FailureTexts {
  const texts: FailureTexts = {};
  if (options.notFound !== undefined) texts.notFound = options.notFound;
  if (options.fix404 !== undefined) texts.fix404 = options.fix404;
  if (options.fix403 !== undefined) texts.fix403 = options.fix403;
  if (options.fixScope !== undefined) texts.fixScope = options.fixScope;
  return texts;
}

/** The authorized requests of one session: a GET with one token refresh on 401, and a JSON GET. */
function createRequests(tokens: TokenSource) {
  /**
   * An authorized GET; on a 401 the token is refreshed once and the request repeated.
   * @param metric the request kind for the engine's timings (FetchInit.metric)
   */
  async function authorizedGet(
    op: OperationContext,
    url: string,
    what: string,
    accept: string,
    metric?: string,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      const token = await tokens.get(op);
      const headers = { authorization: `Bearer ${token}`, accept };
      const init = { method: 'GET' as const, headers, ...(metric ? { metric } : {}) };
      const response = await approvedFetch(op, url, init, what);
      if (response.status === 401 && attempt === 0) {
        tokens.invalidate();
        await response.body?.cancel().catch(() => {});
        continue;
      }
      return response;
    }
  }

  /** Authorized GET of a Google API JSON resource; null for an allowed 404. */
  async function getJson(
    op: OperationContext,
    url: string,
    what: string,
    options: GetJsonOptions = {},
  ): Promise<unknown | null> {
    const response = await authorizedGet(op, url, what, 'application/json', options.metric);
    if (response.status === 200) {
      const json = await readJson(response);
      if (json === null) {
        throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: Google returned an unreadable answer`, {
          retryable: true,
        });
      }
      return json;
    }
    if (response.status === 404 && options.allow404) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    throw await failureFor(op, response, what, failureTexts(options));
  }

  return { authorizedGet, getJson };
}

type Requests = ReturnType<typeof createRequests>;

/** One file's metadata and the configured folder, through the session's JSON GET. */
function createFileAccess(getJson: Requests['getJson']) {
  /** Raw metadata of one file (`fields` as requested), or null when Drive answers 404. */
  async function getFile(
    op: OperationContext,
    id: string,
    fields: string,
    what = 'Drive file metadata',
  ): Promise<Record<string, any> | null> {
    const url = `${DRIVE_FILES}/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`;
    const json = await getJson(op, url, what, { allow404: true, metric: 'drive-metadata' });
    if (json === null) return null;
    if (!isRecord(json) || json.id !== id) {
      throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: Google answered for another file`, { retryable: true });
    }
    return json;
  }

  /**
   * The configured folder: it must exist, be readable, be a folder and not be trashed.
   * @param fields must include id, mimeType, trashed and driveId
   * @param setting the settings field named in fixes
   */
  async function openFolder(
    op: OperationContext,
    folderId: string,
    fields: string,
    setting = 'settings.folderId',
  ): Promise<DriveFolder> {
    const folder = await getFile(op, folderId, fields, 'Drive folder');
    if (!folder) {
      const message = `Drive folder ${folderId} was not found or is not shared with this source`;
      const fix = `Check ${setting} and share the folder with the service account or the authorizing user (Viewer).`;
      throw new SourceFailure('SOURCE_UNAVAILABLE', message, { fix });
    }
    if (folder.mimeType !== FOLDER_MIME) {
      const fix = `Set ${setting} to the ID of a folder (drive.google.com/drive/folders/<ID>).`;
      throw new SourceFailure('SOURCE_CONFIG_INVALID', `${folderId} is not a Drive folder`, { fix });
    }
    if (folder.trashed === true) {
      throw new SourceFailure('SOURCE_UNAVAILABLE', `Drive folder ${folderId} is in the trash`, {
        fix: 'Restore the folder.',
      });
    }
    return { id: folderId, driveId: typeof folder.driveId === 'string' ? folder.driveId : null };
  }

  return { getFile, openFolder };
}

/** Folder listings (files.list) of one folder or of several folders of one corpus. */
function createListing({ authorizedGet, getJson }: Requests) {
  /**
   * One page of a folder's children that are not trashed (files.list), optionally of one MIME type.
   * @param options `fields` of each file
   */
  async function listChildren(
    op: OperationContext,
    folder: DriveFolder,
    pageToken: string | null,
    options: ListOptions & { mimeType?: string | null },
  ): Promise<ListPage> {
    if (!DRIVE_ID.test(folder.id)) throw unexpectedFolderId();
    const ofType = options.mimeType ? ` and mimeType = '${options.mimeType}'` : '';
    const q = `'${folder.id}' in parents${ofType} and trashed = false`;
    const url = listUrl(q, folder.driveId, pageToken, options);
    const json = await getJson(op, url, 'Drive folder listing', { metric: 'drive-list' });
    return listPage(json);
  }

  /**
   * One page of the children of SEVERAL folders of one corpus (files.list with
   * `trashed = false and ('a' in parents or 'b' in parents …)`); `options.fields` must include
   * `parents`, which tells the folders apart. Google refusing the query itself (HTTP 400, 413,
   * 414) is a SourceFailure with `queryRejected: true`, so the caller can split the folders; a 404
   * (a folder of the query no longer exists) one with `notFound: true`. Any other failure is
   * thrown as by listChildren.
   * @param folderIds one batch of parentBatches()
   * @param driveId the shared drive of every folder, or null (My Drive, shared with the account)
   */
  async function listParents(
    op: OperationContext,
    folderIds: readonly string[],
    driveId: string | null,
    pageToken: string | null,
    options: ListOptions,
  ): Promise<ListPage> {
    const url = listUrl(parentsQuery(folderIds), driveId, pageToken, options);
    const what = 'Drive folder listing';
    const response = await authorizedGet(op, url, what, 'application/json', 'drive-list');
    if (response.status === 200) return listPage(await readJson(response));
    const failure = await failureFor(op, response, what);
    if (QUERY_REJECTED.includes(response.status)) throw Object.assign(failure, { queryRejected: true });
    if (response.status === 404) throw Object.assign(failure, { notFound: true });
    throw failure;
  }

  return { listChildren, listParents };
}

/** A Drive client bound to one session's token provider. */
export function createDriveClient(tokens: TokenSource) {
  const requests = createRequests(tokens);
  const { authorizedGet, getJson } = requests;
  const { getFile, openFolder } = createFileAccess(getJson);
  const { listChildren, listParents } = createListing(requests);

  /** The bytes of a (non-Google-native) file, at most `maxBytes` (drive-download.ts). */
  function downloadFile(
    op: OperationContext,
    id: string,
    maxBytes: number,
    what: string,
    options: DownloadOptions = {},
  ): Promise<Uint8Array> {
    return download(authorizedGet, op, id, maxBytes, what, options);
  }

  return { getJson, getFile, openFolder, listChildren, listParents, download: downloadFile };
}

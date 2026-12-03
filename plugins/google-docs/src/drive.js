// Read-only Google Drive v3 access shared by the Google connectors
// (google-docs, google-drive-markdown): authorized GETs with one token
// refresh on a 401, file metadata, folder checks, one page of a folder's
// children, and bounded downloads of a file's bytes (`alt=media`). Every
// request goes through approvedFetch (http.js): budget, deadline,
// cancellation and the Google error mapping (failureFor). Messages never
// contain URLs, tokens or provider bodies.
//
// Exported to other connectors as `@foliwake/google-docs/drive` (package.json
// "exports"); the shape is deliberately small so a later transport/format
// split can move it into its own package unchanged.
import { SourceFailure, approvedFetch, failureFor, isRecord, readJson } from './http.js';

/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */

export const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DOC_MIME = 'application/vnd.google-apps.document';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
/** Google-native (Docs editors and other Workspace) types share this prefix; they have no bytes to download. */
export const GOOGLE_APPS_PREFIX = 'application/vnd.google-apps.';
/** Drive file IDs: URL-safe base64 alphabet (safe to put between quotes in a files.list query). */
export const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
/**
 * The longest files.list URL listParents sends, page token included. Drive documents no limit
 * for `q` or the number of OR terms; Google front ends accept URLs of about 8 KiB, so this stays
 * well below (and a rejected query is split again by the caller).
 */
export const MAX_LIST_URL = 6000;
/** Room kept in MAX_LIST_URL for a nextPageToken (Drive's tokens are a few hundred characters at most). */
const PAGE_TOKEN_ROOM = 1000;
/** HTTP statuses with which Google refuses a query itself (malformed, too long), not access to it. */
const QUERY_REJECTED = [400, 413, 414];

/**
 * @typedef {object} TokenSource  What createTokenProvider (auth.js) returns.
 * @property {(op: OperationContext) => Promise<string>} get
 * @property {() => void} invalidate
 */

/**
 * A Drive client bound to one session's token provider.
 * @param {TokenSource} tokens
 */
export function createDriveClient(tokens) {
  /**
   * An authorized GET; on a 401 the token is refreshed once and the request repeated.
   * @param {OperationContext} op
   * @param {string} url
   * @param {string} what
   * @param {string} accept
   * @param {string} [metric] the request kind for the engine's timings (FetchInit.metric)
   * @returns {Promise<Response>}
   */
  async function authorizedGet(op, url, what, accept, metric) {
    for (let attempt = 0; ; attempt += 1) {
      const token = await tokens.get(op);
      const init = { method: /** @type {'GET'} */ ('GET'), headers: { authorization: `Bearer ${token}`, accept }, ...(metric ? { metric } : {}) };
      const response = await approvedFetch(op, url, init, what);
      if (response.status === 401 && attempt === 0) {
        tokens.invalidate();
        await response.body?.cancel().catch(() => {});
        continue;
      }
      return response;
    }
  }

  /**
   * Authorized GET of a Google API JSON resource.
   * @param {OperationContext} op
   * @param {string} url
   * @param {string} what
   * @param {{ allow404?: boolean, notFound?: string, fix404?: string, fix403?: string, metric?: string }} [options]
   * @returns {Promise<unknown | null>} null for an allowed 404
   */
  async function getJson(op, url, what, options = {}) {
    const response = await authorizedGet(op, url, what, 'application/json', options.metric);
    if (response.status === 200) {
      const json = await readJson(response);
      if (json === null) throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: Google returned an unreadable answer`, { retryable: true });
      return json;
    }
    if (response.status === 404 && options.allow404) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    /** @type {{ notFound?: string, fix404?: string, fix403?: string }} */
    const texts = {};
    if (options.notFound !== undefined) texts.notFound = options.notFound;
    if (options.fix404 !== undefined) texts.fix404 = options.fix404;
    if (options.fix403 !== undefined) texts.fix403 = options.fix403;
    throw await failureFor(op, response, what, texts);
  }

  /**
   * Raw metadata of one file (`fields` as requested), or null when Drive answers 404.
   * @param {OperationContext} op
   * @param {string} id
   * @param {string} fields
   * @param {string} [what]
   * @returns {Promise<Record<string, any> | null>}
   */
  async function getFile(op, id, fields, what = 'Drive file metadata') {
    const url = `${DRIVE_FILES}/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`;
    const json = await getJson(op, url, what, { allow404: true, metric: 'drive-metadata' });
    if (json === null) return null;
    if (!isRecord(json) || json.id !== id) throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: Google answered for another file`, { retryable: true });
    return json;
  }

  /**
   * The configured folder: it must exist, be readable, be a folder and not be trashed.
   * @param {OperationContext} op
   * @param {string} folderId
   * @param {string} fields must include id, mimeType, trashed and driveId
   * @param {string} [setting] the settings field named in fixes
   * @returns {Promise<{ id: string, driveId: string | null }>}
   */
  async function openFolder(op, folderId, fields, setting = 'settings.folderId') {
    const folder = await getFile(op, folderId, fields, 'Drive folder');
    if (!folder) throw new SourceFailure('SOURCE_UNAVAILABLE', `Drive folder ${folderId} was not found or is not shared with this source`, { fix: `Check ${setting} and share the folder with the service account or the authorizing user (Viewer).` });
    if (folder.mimeType !== FOLDER_MIME) throw new SourceFailure('SOURCE_CONFIG_INVALID', `${folderId} is not a Drive folder`, { fix: `Set ${setting} to the ID of a folder (drive.google.com/drive/folders/<ID>).` });
    if (folder.trashed === true) throw new SourceFailure('SOURCE_UNAVAILABLE', `Drive folder ${folderId} is in the trash`, { fix: 'Restore the folder.' });
    return { id: folderId, driveId: typeof folder.driveId === 'string' ? folder.driveId : null };
  }

  /**
   * One page of a folder's children that are not trashed (files.list), optionally of one MIME type.
   * @param {OperationContext} op
   * @param {{ id: string, driveId: string | null }} folder
   * @param {string | null} pageToken
   * @param {{ fields: string, pageSize: number, mimeType?: string | null }} options `fields` of each file
   * @returns {Promise<{ files: Array<Record<string, any>>, next: string | null }>}
   */
  async function listChildren(op, folder, pageToken, options) {
    if (!DRIVE_ID.test(folder.id)) throw new SourceFailure('SOURCE_UNAVAILABLE', 'Drive returned a folder ID of an unexpected form', { retryable: false });
    const q = `'${folder.id}' in parents${options.mimeType ? ` and mimeType = '${options.mimeType}'` : ''} and trashed = false`;
    const json = await getJson(op, listUrl(q, folder.driveId, pageToken, options), 'Drive folder listing', { metric: 'drive-list' });
    return listPage(json);
  }

  /**
   * One page of the children of SEVERAL folders of one corpus (files.list with
   * `trashed = false and ('a' in parents or 'b' in parents …)`); `options.fields` must include
   * `parents`, which tells the folders apart. Google refusing the query itself (HTTP 400, 413,
   * 414) is a SourceFailure with `queryRejected: true`, so the caller can split the folders; a 404
   * (a folder of the query no longer exists) one with `notFound: true`. Any other failure is
   * thrown as by listChildren.
   * @param {OperationContext} op
   * @param {readonly string[]} folderIds one batch of parentBatches()
   * @param {string | null} driveId the shared drive of every folder, or null (My Drive, shared with the account)
   * @param {string | null} pageToken
   * @param {{ fields: string, pageSize: number }} options
   * @returns {Promise<{ files: Array<Record<string, any>>, next: string | null }>}
   */
  async function listParents(op, folderIds, driveId, pageToken, options) {
    const url = listUrl(parentsQuery(folderIds), driveId, pageToken, options);
    const what = 'Drive folder listing';
    const response = await authorizedGet(op, url, what, 'application/json', 'drive-list');
    if (response.status === 200) return listPage(await readJson(response));
    const failure = await failureFor(op, response, what);
    if (QUERY_REJECTED.includes(response.status)) throw Object.assign(failure, { queryRejected: true });
    if (response.status === 404) throw Object.assign(failure, { notFound: true });
    throw failure;
  }

  /**
   * The bytes of a (non-Google-native) file, at most `maxBytes`: checked against
   * the declared Content-Length before reading and while streaming (a larger
   * file is SOURCE_LIMIT_EXCEEDED with `fileTooLarge: true`).
   * @param {OperationContext} op
   * @param {string} id
   * @param {number} maxBytes
   * @param {string} what names the file in messages (a path, never a URL)
   * @param {{ expectedSize?: number | null }} [options] the listed size: when it is within `maxBytes`,
   *   a different Content-Length or body length is SOURCE_CHANGED (retryable), never a size-limit error
   * @returns {Promise<Uint8Array>}
   */
  async function download(op, id, maxBytes, what, options = {}) {
    const expected = typeof options.expectedSize === 'number' && Number.isSafeInteger(options.expectedSize) && options.expectedSize >= 0 && options.expectedSize <= maxBytes ? options.expectedSize : null;
    // With a listed size within the limit, any other byte count means the file changed after it was listed.
    const changed = () => new SourceFailure('SOURCE_CHANGED', `${what} changed while it was downloaded (Drive listed ${expected} bytes)`, { retryable: true, fix: 'Sync again when the file is saved.' });
    const response = await authorizedGet(op, `${DRIVE_FILES}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, what, '*/*', 'drive-download');
    if (response.status !== 200) throw await failureFor(op, response, what, { notFound: 'not found, deleted or no longer shared with this source', fix404: 'Sync again; if it persists, check that the file still exists and is shared.' });
    // `fileTooLarge` tells this file's own size apart from the operation's request or time budget.
    const tooLarge = (/** @type {number} */ n) => Object.assign(new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${what} has ${n} bytes (limit ${maxBytes})`, { retryable: false, fix: 'Use a smaller file.' }), { fileTooLarge: true });
    const declared = Number(response.headers.get('content-length') ?? Number.NaN);
    if (expected !== null && Number.isFinite(declared) && declared !== expected) {
      await response.body?.cancel().catch(() => {});
      throw changed();
    }
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw tooLarge(declared);
    }
    if (!response.body) return new Uint8Array(0);
    const reader = response.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let total = 0;
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        if (op.signal.aborted) throw new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
        throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the download was interrupted`, { retryable: true });
      }
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (expected !== null && total > expected) {
        await reader.cancel().catch(() => {});
        throw changed();
      }
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge(total);
      }
      chunks.push(chunk.value);
    }
    if (expected !== null && total !== expected) throw changed();
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }

  return { getJson, getFile, openFolder, listChildren, listParents, download };
}

/** The files.list query for the children of `folderIds`. @param {readonly string[]} folderIds */
function parentsQuery(folderIds) {
  if (!folderIds.every((id) => DRIVE_ID.test(id))) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', 'Drive returned a folder ID of an unexpected form', { retryable: false });
  }
  return `trashed = false and (${folderIds.map((id) => `'${id}' in parents`).join(' or ')})`;
}

/**
 * A files.list URL: the query, the fields of each file, the corpus (`corpora=drive` and the
 * driveId for a shared drive; `corpora=user` for My Drive, also a folder shared from another
 * account's My Drive), the page size and token.
 * @param {string} q
 * @param {string | null} driveId
 * @param {string | null} pageToken
 * @param {{ fields: string, pageSize: number }} options
 */
function listUrl(q, driveId, pageToken, options) {
  const fields = `nextPageToken,incompleteSearch,files(${options.fields})`;
  const params = new URLSearchParams({ q, fields, pageSize: String(options.pageSize), supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' });
  if (driveId) {
    params.set('corpora', 'drive');
    params.set('driveId', driveId);
  } else params.set('corpora', 'user');
  if (pageToken !== null) params.set('pageToken', pageToken);
  return `${DRIVE_FILES}?${params}`;
}

/** A files.list answer: its files with an ID and the next page token; an incomplete search is refused. @param {unknown} json */
function listPage(json) {
  if (!isRecord(json) || !Array.isArray(json.files)) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', 'Drive folder listing: unexpected answer', { retryable: true });
  }
  if (json.incompleteSearch === true) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', 'Drive reported an incomplete folder listing', { retryable: true, fix: 'Sync again.' });
  }
  const next = typeof json.nextPageToken === 'string' && json.nextPageToken !== '' ? json.nextPageToken : null;
  return { files: json.files.filter((f) => isRecord(f) && typeof f.id === 'string'), next };
}

/**
 * `folderIds` in batches for listParents, in order: each batch's URL (with room for a page token)
 * at most `maxUrl` characters. A folder ID alone always makes a batch.
 * @param {readonly string[]} folderIds
 * @param {string | null} driveId
 * @param {{ fields: string, pageSize: number }} options
 * @param {number} [maxUrl]
 * @returns {string[][]}
 */
export function parentBatches(folderIds, driveId, options, maxUrl = MAX_LIST_URL) {
  // URL length of a batch: the URL of an empty term list plus each term, encoded as URLSearchParams
  // encodes the query (" or " between terms), so a batch is measured once, not rebuilt per folder.
  const encoded = (/** @type {string} */ text) => new URLSearchParams({ q: text }).toString().length - 2;
  const base = listUrl(parentsQuery([]), driveId, null, options).length + PAGE_TOKEN_ROOM;
  /** @type {string[][]} */
  const batches = [];
  /** @type {string[]} */
  let batch = [];
  let length = base;
  for (const id of folderIds) {
    const term = encoded(parentsQuery([id]).slice('trashed = false and ('.length, -1)) + (batch.length > 0 ? encoded(' or ') : 0);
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

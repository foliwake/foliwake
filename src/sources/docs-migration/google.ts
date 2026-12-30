// Google for `foliwake drive to-docs`, run by the site owner on their own computer: one OAuth consent in the
// browser (installed-app flow, loopback redirect, PKCE; the token stays in memory and is never stored), the
// upload of the Word file into the lesson folder with conversion to Google Docs, and the converted document
// read back (documents.get without suggestions, its images from their short-lived contentUri), the named ranges
// that carry its invisible IDs (batchUpdate, only at the revision read), and --replace-content: the Word file
// written into an existing document (files.update, the same file ID).
// Scope `drive.file`: the tool sees only the files it creates. It never reads or changes anything else.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const SCOPE_DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType';
const UPDATE_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const DOCS_URL = 'https://docs.googleapis.com/v1/documents';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOC_MIME = 'application/vnd.google-apps.document';
const CONSENT_TIMEOUT_MS = 5 * 60_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface OAuthClient {
  clientId: string;
  clientSecret: string | null;
}

const base64url = (bytes: Buffer): string => bytes.toString('base64url');

/** The consent URL and the PKCE verifier for one authorization. */
export function consentRequest(client: OAuthClient, redirectUri: string, scope: string, state: string) {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const query = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    access_type: 'online',
    prompt: 'consent',
  });
  return { url: `${AUTH_URL}?${query}`, verifier };
}

/** The code the browser brings back to the loopback address (state checked), within five minutes. */
function awaitCode(state: string): Promise<{ redirectUri: string; code: Promise<string>; close: () => void }> {
  let resolveCode: (code: string) => void = () => {};
  let rejectCode: (error: Error) => void = () => {};
  const code = new Promise<string>((resolve, reject) => ((resolveCode = resolve), (rejectCode = reject)));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ok = url.searchParams.get('state') === state && url.searchParams.get('code');
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(ok ? 'Foliwake: access granted. You can close this tab.' : 'Foliwake: the consent was not completed.');
    if (ok) resolveCode(String(url.searchParams.get('code')));
    else rejectCode(new Error(`Google consent was not completed (${url.searchParams.get('error') ?? 'no code'})`));
  });
  const timer = setTimeout(() => rejectCode(new Error('Google consent timed out after 5 minutes')), CONSENT_TIMEOUT_MS);
  const close = () => (clearTimeout(timer), server.close());
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ redirectUri: `http://127.0.0.1:${port}`, code, close });
    });
  });
}

/** An access token for `scope` after the owner's consent in the browser (`show` prints or opens the URL). */
export async function authorize(client: OAuthClient, scope: string, show: (url: string) => void, fetchImpl: FetchLike = fetch): Promise<string> {
  const state = base64url(randomBytes(16));
  const loopback = await awaitCode(state);
  try {
    const request = consentRequest(client, loopback.redirectUri, scope, state);
    show(request.url);
    const code = await loopback.code;
    return await exchangeCode(client, code, request.verifier, loopback.redirectUri, fetchImpl);
  } finally {
    loopback.close();
  }
}

async function exchangeCode(client: OAuthClient, code: string, verifier: string, redirectUri: string, fetchImpl: FetchLike): Promise<string> {
  const form = new URLSearchParams({ code, client_id: client.clientId, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier });
  if (client.clientSecret) form.set('client_secret', client.clientSecret);
  const response = await fetchImpl(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
  const json = (await response.json().catch(() => null)) as { access_token?: unknown } | null;
  if (!response.ok || typeof json?.access_token !== 'string') throw new Error(`Google refused the authorization code (HTTP ${response.status})`);
  return json.access_token;
}

/** A Drive multipart upload body: the file's metadata, then the Word file. */
function multipartDocx(metadata: Record<string, unknown>, bytes: Uint8Array): { body: Buffer; contentType: string } {
  const boundary = `foliwake-${randomBytes(8).toString('hex')}`;
  const json = `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`;
  const file = `--${boundary}\r\ncontent-type: ${DOCX_MIME}\r\n\r\n`;
  const end = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([Buffer.from(json + file), Buffer.from(bytes), Buffer.from(end)]);
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

/** Uploads the Word file into `folderId` as a Google Docs document named `name`; returns its ID. */
export async function uploadAsDoc(token: string, upload: { name: string; folderId: string; bytes: Uint8Array }, fetchImpl: FetchLike = fetch): Promise<string> {
  const metadata = { name: upload.name, mimeType: DOC_MIME, parents: [upload.folderId] };
  const { body, contentType } = multipartDocx(metadata, upload.bytes);
  const headers = { authorization: `Bearer ${token}`, 'content-type': contentType };
  const response = await fetchImpl(UPLOAD_URL, { method: 'POST', headers, body });
  const json = (await response.json().catch(() => null)) as { id?: unknown; mimeType?: unknown } | null;
  if (!response.ok || typeof json?.id !== 'string') throw new Error(`Google Drive refused the upload (HTTP ${response.status}); check the folder ID and that you can add files to it`);
  if (json.mimeType !== DOC_MIME) throw new Error(`Google Drive stored the file as ${String(json.mimeType)}, not as a Google Docs document`);
  return json.id;
}

/** How documents.get shows suggestions: left out (as the Drive folder reader reads), or marked inline. */
export type SuggestionsView = 'PREVIEW_WITHOUT_SUGGESTIONS' | 'SUGGESTIONS_INLINE';

/** The document as the Drive folder reader reads it (one tab, suggestions left out), or with `view`. */
export async function readDocument(
  token: string,
  id: string,
  fetchImpl: FetchLike = fetch,
  view: SuggestionsView = 'PREVIEW_WITHOUT_SUGGESTIONS',
): Promise<Record<string, any>> {
  const url = `${DOCS_URL}/${encodeURIComponent(id)}?includeTabsContent=true&suggestionsViewMode=${view}`;
  const response = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`Google Docs did not return document ${id} (HTTP ${response.status})`);
  return (await response.json()) as Record<string, any>;
}

/** The bytes of every image of the document's first tab, by inline object ID (contentUri, no token sent). */
export async function readImages(document: Record<string, any>, fetchImpl: FetchLike = fetch): Promise<Map<string, Uint8Array>> {
  const objects = (document.tabs?.[0]?.documentTab?.inlineObjects ?? {}) as Record<string, any>;
  const out = new Map<string, Uint8Array>();
  for (const [id, object] of Object.entries(objects)) {
    const uri = object?.inlineObjectProperties?.embeddedObject?.imageProperties?.contentUri;
    if (typeof uri !== 'string') continue;
    const response = await fetchImpl(uri);
    if (!response.ok) throw new Error(`an image of the document could not be downloaded (HTTP ${response.status})`);
    out.set(id, new Uint8Array(await response.arrayBuffer()));
  }
  return out;
}

/**
 * Replaces the content of Google Docs document `id` with the Word file (Drive files.update, converted by Google):
 * the same file ID, a new revision in its history. Drive takes no revision precondition here: the caller checks
 * the revision just before.
 */
export async function replaceWithDocx(token: string, id: string, bytes: Uint8Array, fetchImpl: FetchLike = fetch) {
  const url = `${UPDATE_URL}/${encodeURIComponent(id)}?uploadType=multipart&supportsAllDrives=true&fields=id,mimeType`;
  const { body, contentType } = multipartDocx({}, bytes);
  const headers = { authorization: `Bearer ${token}`, 'content-type': contentType };
  const response = await fetchImpl(url, { method: 'PATCH', headers, body });
  const json = (await response.json().catch(() => null)) as { id?: unknown; mimeType?: unknown } | null;
  if (!response.ok) throw new Error(`Google Drive refused to replace document ${id} (HTTP ${response.status})`);
  if (json?.id !== id) throw new Error(`Google Drive answered file ${String(json?.id)}, not document ${id}`);
  if (json.mimeType !== DOC_MIME) throw new Error(`Google Drive left document ${id} as ${String(json.mimeType)}`);
}

/**
 * Applies `requests` to document `id` in one batchUpdate, only if it is still at `revisionId` (Google answers 400
 * otherwise: someone edited it since it was read). Returns the document's new revision.
 */
/** A copy of a Drive file (named `name`, in folder `parent`); returns its ID. */
export async function copyDocument(token: string, id: string, name: string, parent: string, fetchImpl: FetchLike = fetch): Promise<string> {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}/copy?supportsAllDrives=true&fields=id`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8' };
  const response = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify({ name, parents: [parent] }) });
  const json = (await response.json().catch(() => null)) as { id?: unknown } | null;
  if (!response.ok || typeof json?.id !== 'string') throw new Error(`Google Drive did not copy document ${id} (HTTP ${response.status})`);
  return json.id;
}

/** Deletes a Drive file this tool created (a check copy): permanently, not to the trash. */
export async function deleteFile(token: string, id: string, fetchImpl: FetchLike = fetch): Promise<void> {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?supportsAllDrives=true`;
  const response = await fetchImpl(url, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  if (!response.ok && response.status !== 404) throw new Error(`Google Drive did not delete file ${id} (HTTP ${response.status})`);
}

export async function batchUpdate(token: string, id: string, requests: readonly unknown[], revisionId: string, fetchImpl: FetchLike = fetch): Promise<string | null> {
  const body = JSON.stringify({ requests, writeControl: { requiredRevisionId: revisionId } });
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8' };
  const response = await fetchImpl(`${DOCS_URL}/${encodeURIComponent(id)}:batchUpdate`, { method: 'POST', headers, body });
  const json = (await response.json().catch(() => null)) as { writeControl?: { requiredRevisionId?: unknown }; error?: { message?: unknown } } | null;
  if (!response.ok) {
    const why = typeof json?.error?.message === 'string' ? `: ${json.error.message}` : '';
    const changed = response.status === 400 && /revision/i.test(why) ? ' (the document changed since it was read; run again)' : '';
    throw new Error(`Google Docs refused the change of document ${id} (HTTP ${response.status}${why})${changed}`);
  }
  const revision = json?.writeControl?.requiredRevisionId;
  return typeof revision === 'string' ? revision : null;
}

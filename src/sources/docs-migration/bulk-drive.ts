// Google Drive for `foliwake drive to-docs --tree … --upload`: the new folder tree and the documents in it.
// Scope `drive.file`: the tool may create folders and files under a folder the owner chose, and it sees only
// what it created, so a listing finds exactly the folders and documents an earlier run made (a rerun reuses
// them instead of making a second copy). Requests are sent one at a time; a 429 or 5xx answer is retried
// with growing pauses. An upload (POST) is retried only on 429: after a 5xx Google may have created the file,
// and the next run finds it by listing instead of uploading it twice.
import type { FetchLike } from './google.js';

const FILES_URL = 'https://www.googleapis.com/drive/v3/files';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DOC_MIME = 'application/vnd.google-apps.document';

export interface Backoff {
  /** how many times one request is sent at most */
  attempts: number;
  /** the first pause in ms; each next one doubles */
  firstDelayMs: number;
  sleep: (ms: number) => Promise<void>;
}

export const DEFAULT_BACKOFF: Backoff = {
  attempts: 6,
  firstDelayMs: 1000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** A fetch that retries Google's "slow down" (429) and server errors (5xx), with growing pauses. */
export function retryingFetch(fetchImpl: FetchLike, backoff: Backoff = DEFAULT_BACKOFF, log: (line: string) => void = () => {}): FetchLike {
  return async (url, init = {}) => {
    const upload = (init.method ?? 'GET').toUpperCase() === 'POST';
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetchImpl(url, init).catch((error: unknown) => {
        if (upload || attempt >= backoff.attempts) throw error;
        return null;
      });
      if (response !== null && !retryable(response.status, upload)) return response;
      if (attempt >= backoff.attempts) return response as Response;
      const delay = pauseOf(response, backoff.firstDelayMs * 2 ** (attempt - 1));
      log(`  Google answered ${response?.status ?? 'a network error'}; trying again in ${Math.round(delay / 1000)} s.`);
      await backoff.sleep(delay);
    }
  };
}

function retryable(status: number, upload: boolean): boolean {
  return status === 429 || (!upload && status >= 500);
}

/** The pause Google asks for (Retry-After, seconds) when longer than ours. */
function pauseOf(response: Response | null, ours: number): number {
  const asked = Number(response?.headers.get('retry-after'));
  return Number.isFinite(asked) && asked * 1000 > ours ? asked * 1000 : ours;
}

/** A Drive query string value: backslash and quote escaped. */
const quoted = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** The files of `mimeType` named `name` in `parent` that this tool can see (those it created). */
export async function filesNamed(token: string, parent: string, name: string, mimeType: string, fetchImpl: FetchLike): Promise<string[]> {
  const q = `${quoted(parent)} in parents and name = ${quoted(name)} and mimeType = ${quoted(mimeType)} and trashed = false`;
  const query = new URLSearchParams({ q, fields: 'files(id,name)', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', pageSize: '10' });
  const response = await fetchImpl(`${FILES_URL}?${query}`, { headers: { authorization: `Bearer ${token}` } });
  const json = (await response.json().catch(() => null)) as { files?: Array<{ id?: unknown }> } | null;
  if (!response.ok || !Array.isArray(json?.files)) throw new Error(`Google Drive did not list folder ${parent} (HTTP ${response.status})`);
  return json.files.map((file) => String(file.id));
}

/** Creates a folder `name` in `parent`; returns its ID. */
export async function createFolder(token: string, parent: string, name: string, fetchImpl: FetchLike): Promise<string> {
  const url = `${FILES_URL}?supportsAllDrives=true&fields=id,mimeType`;
  const body = JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] });
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8' };
  const response = await fetchImpl(url, { method: 'POST', headers, body });
  const json = (await response.json().catch(() => null)) as { id?: unknown } | null;
  if (!response.ok || typeof json?.id !== 'string') {
    throw new Error(`Google Drive did not create folder "${name}" in ${parent} (HTTP ${response.status}); check --to and that you can add files to it`);
  }
  return json.id;
}

/** The folder `name` in `parent`: the one an earlier run created, else a new one. Two of them is an error. */
export async function ensureFolder(token: string, parent: string, name: string, fetchImpl: FetchLike): Promise<string> {
  const found = await filesNamed(token, parent, name, FOLDER_MIME, fetchImpl);
  if (found.length > 1) throw new Error(`folder ${parent} has ${found.length} folders named "${name}" (${found.join(', ')}); remove all but one`);
  return found[0] ?? createFolder(token, parent, name, fetchImpl);
}

/** The document `name` an earlier run uploaded into `folder` (null: none). Two of them is an error. */
export async function documentNamed(token: string, folder: string, name: string, fetchImpl: FetchLike): Promise<string | null> {
  const found = await filesNamed(token, folder, name, DOC_MIME, fetchImpl);
  if (found.length > 1) throw new Error(`folder ${folder} has ${found.length} documents named "${name}" (${found.join(', ')}); remove all but one`);
  return found[0] ?? null;
}

// The documents `foliwake drive stamp-ids` goes through: those a `drive to-docs --tree … --upload` manifest
// records as done (bulk-manifest.ts), every Google Docs document under a Drive folder (its subfolders too; with
// drive.file Drive lists only what this tool created), or one document.
import { readFile } from 'node:fs/promises';

import { DOC_MIME, FOLDER_MIME } from './bulk-drive.js';
import type { Manifest } from './bulk-manifest.js';
import type { FetchLike } from './google.js';
import type { StampTarget } from './stamp-ids.js';

const FILES_URL = 'https://www.googleapis.com/drive/v3/files';

/** The documents a manifest records as uploaded and checked, by their path in the tree. */
export async function manifestTargets(file: string): Promise<StampTarget[]> {
  const manifest = JSON.parse(await readFile(file, 'utf8')) as Manifest;
  if (manifest.version !== 1 || typeof manifest.items !== 'object')
    throw new Error(`${file} is not a to-docs manifest`);
  const done = Object.entries(manifest.items).filter(
    ([, item]) => item.status === 'done' && typeof item.documentId === 'string',
  );
  return done
    .map(([label, item]) => ({ id: item.documentId as string, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

interface Listed {
  id: string;
  name: string;
  mimeType: string;
}

/** Every document under `folderId`, depth first, labelled by its folder path. */
export async function folderTargets(
  token: string,
  folderId: string,
  fetchImpl: FetchLike,
  at = '',
): Promise<StampTarget[]> {
  const out: StampTarget[] = [];
  for (const file of await children(token, folderId, fetchImpl)) {
    const label = at === '' ? file.name : `${at}/${file.name}`;
    if (file.mimeType === DOC_MIME) out.push({ id: file.id, label });
    else if (file.mimeType === FOLDER_MIME) out.push(...(await folderTargets(token, file.id, fetchImpl, label)));
  }
  return out;
}

async function children(token: string, folderId: string, fetchImpl: FetchLike): Promise<Listed[]> {
  const out: Listed[] = [];
  let page: string | null = null;
  do {
    const q = `'${folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' in parents and trashed = false`;
    const query = new URLSearchParams({
      q,
      fields: 'nextPageToken,files(id,name,mimeType)',
      pageSize: '1000',
      orderBy: 'name',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (page !== null) query.set('pageToken', page);
    const response = await fetchImpl(`${FILES_URL}?${query}`, { headers: { authorization: `Bearer ${token}` } });
    const json = (await response.json().catch(() => null)) as { files?: Listed[]; nextPageToken?: string } | null;
    if (!response.ok || !Array.isArray(json?.files))
      throw new Error(`Google Drive did not list folder ${folderId} (HTTP ${response.status})`);
    out.push(...json.files);
    page = typeof json.nextPageToken === 'string' ? json.nextPageToken : null;
  } while (page !== null);
  return out;
}

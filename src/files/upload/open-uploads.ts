// The multipart uploads this site has open at its store, as one small record: `uploads/open.json`. A store keeps the
// parts of an upload that nobody ends, and charges for them, and the engine cannot ask it what is open. So an upload is
// written down before it is begun and struck out once the store has joined or dropped its parts. What stays past the
// lifetime of its session was abandoned, or could not be dropped then: an upload batch ends it, at most every ten
// minutes. Two things need a bucket lifecycle rule for unfinished uploads: a site where nobody uploads any more, and an
// upload begun by a server that stopped before the session named it.
import { hasMultipart } from '@foliwake/versioned-repository/store';

import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import type { UploadContext } from './context.js';
import { storeBusy } from './problems.js';
import { type UploadSessionRecord, isExpired, isUploadId, readSession, updateSession } from './sessions.js';
import { type Stored, createRecord, readRecord, replaceRecord } from './store-json.js';

export const OPEN_UPLOADS_KEY = 'uploads/open.json';

/** By session id: when its session expires. */
type Expiries = Record<string, string>;

interface OpenUploads {
  version: 1;
  sessions: Expiries;
}

const ATTEMPTS = 6;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
/** At most this many uploads are ended by one sweep, so that the batch it runs in is not held up. */
const ENDED_AT_ONCE = 20;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function isOpenUploads(value: unknown): value is OpenUploads {
  if (!isObject(value) || value.version !== 1 || !isObject(value.sessions)) return false;
  return Object.entries(value.sessions).every(([id, at]) => isUploadId(id) && Number.isFinite(Date.parse(String(at))));
}

async function read(store: Store): Promise<Stored<OpenUploads> | null> {
  const found = await readRecord<OpenUploads>(store, OPEN_UPLOADS_KEY);
  if (found === null || isOpenUploads(found.value)) return found;
  throw new StoreError('integrity', `${OPEN_UPLOADS_KEY} is not the list of open uploads`);
}

/** Writes the list as `change` makes it, over the token read; false when other writers came first every time. */
async function rewrite(store: Store, change: (sessions: Expiries) => Expiries): Promise<boolean> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const found = await read(store);
    const before = found?.value.sessions ?? {};
    const sessions = change(before);
    if (sessions === before) return true;
    const value: OpenUploads = { version: 1, sessions };
    const written =
      found === null
        ? await createRecord(store, OPEN_UPLOADS_KEY, value)
        : await replaceRecord(store, OPEN_UPLOADS_KEY, value, found.token);
    if (written !== null) return true;
  }
  return false;
}

/** Writes the upload of a session down, before the store begins it. */
export async function noteOpen(store: Store, { id, expiresAt }: UploadSessionRecord): Promise<void> {
  if (!(await rewrite(store, (sessions) => ({ ...sessions, [id]: expiresAt })))) throw storeBusy();
}

const without = (sessions: Expiries, id: string): Expiries => {
  if (!Object.hasOwn(sessions, id)) return sessions;
  const { [id]: _ended, ...rest } = sessions;
  return rest;
};

/** Strikes out an upload that the store has joined or dropped; best effort, as a later sweep finds it too. */
export async function noteEnded(store: Store, id: string): Promise<void> {
  await rewrite(store, (sessions) => without(sessions, id)).catch(() => false);
}

/** Drops the parts of a session at the store. One that cannot be dropped now stays written down for a sweep. */
export async function dropStoreUpload(store: Store, { id, key, storeUploadId }: UploadSessionRecord): Promise<void> {
  if (storeUploadId === undefined || !hasMultipart(store)) return;
  try {
    await store.abortMultipart(key, storeUploadId);
  } catch {
    return;
  }
  await noteEnded(store, id);
}

const EXPIRED = { code: 'UPLOAD_EXPIRED', message: 'The upload session expired; start the upload again.' };

/** Ends one upload whose session is over its time. The session is closed first, so that no part comes meanwhile. */
async function endAbandoned({ site: { store }, settings }: UploadContext, id: string): Promise<void> {
  const found = await readSession(store, id);
  if (found === null || found.value.state === 'complete') return noteEnded(store, id);
  if (found.value.state === 'open') {
    if (!isExpired(found.value, settings.now())) return;
    const closed = await updateSession(store, found, { state: 'aborted', outcome: EXPIRED }, settings.now());
    if (closed === null) return;
  }
  if (found.value.storeUploadId === undefined) return noteEnded(store, id);
  await dropStoreUpload(store, found.value);
}

/** By storage: when its list was last looked at by this process. */
const sweeps = new Map<string, number>();

/** Ends what was abandoned, unless this process looked in the last ten minutes. Never throws. */
export async function sweepUploadsNow(context: UploadContext): Promise<void> {
  const { store, storage } = context.site;
  const now = context.settings.now();
  if (!hasMultipart(store) || now - (sweeps.get(storage) ?? -Infinity) < SWEEP_EVERY_MS) return;
  sweeps.set(storage, now);
  try {
    const sessions = (await read(store))?.value.sessions ?? {};
    const abandoned = Object.keys(sessions).filter((id) => Date.parse(sessions[id]!) <= now);
    for (const id of abandoned.slice(0, ENDED_AT_ONCE)) await endAbandoned(context, id);
  } catch {
    // The batch it runs in is not about these uploads; the next sweep looks again.
  }
}

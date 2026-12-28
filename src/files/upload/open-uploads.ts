// The multipart uploads this site has open at its store, as one small record: `uploads/open.json`. A store keeps the
// parts of an upload that nobody ends, and charges for them, and the engine cannot ask it what is open. So an upload is
// written down before it is begun and struck out only once the store has joined its parts, dropped them, or says that
// it does not know the upload, whatever became of its session: a file may be stored by another upload while the parts
// of this one stay. What is left past the lifetime of its session was abandoned, or could not be dropped then: an
// upload batch drops it, at most every ten minutes, and tries again until the store does. An upload that no session
// names (two first parts at once begin two) is written down by itself when it cannot be dropped.
//
// Two things need a bucket lifecycle rule for unfinished uploads: a site where nobody uploads any more, and an upload
// begun by a server that stopped before the session named it.
import { type MultipartStore, MultipartUploadGone, hasMultipart } from '@foliwake/versioned-repository/store';

import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import type { UploadContext } from './context.js';
import { storeBusy } from './problems.js';
import { type UploadSessionRecord, isExpired, isUploadId, readSession, updateSession } from './sessions.js';
import { type Stored, createRecord, readRecord, replaceRecord } from './store-json.js';

export const OPEN_UPLOADS_KEY = 'uploads/open.json';

/** By session id: when its session expires. */
type Expiries = Record<string, string>;

/** A store upload that no session names; `expiresAt`: when the session it was begun for expires. */
interface Nameless {
  key: string;
  uploadId: string;
  expiresAt: string;
}

interface OpenUploads {
  version: 1;
  sessions: Expiries;
  nameless?: Nameless[];
}

type Open = Required<Omit<OpenUploads, 'version'>>;

const ATTEMPTS = 6;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
/** At most this many uploads are ended by one sweep, so that the batch it runs in is not held up. */
const ENDED_AT_ONCE = 20;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isNameless = (value: unknown): value is Nameless =>
  isObject(value) &&
  typeof value.key === 'string' &&
  typeof value.uploadId === 'string' &&
  Number.isFinite(Date.parse(String(value.expiresAt)));

function isOpenUploads(value: unknown): value is OpenUploads {
  if (!isObject(value) || value.version !== 1 || !isObject(value.sessions)) return false;
  const { nameless = [] } = value;
  if (!Array.isArray(nameless) || !nameless.every(isNameless)) return false;
  return Object.entries(value.sessions).every(([id, at]) => isUploadId(id) && Number.isFinite(Date.parse(String(at))));
}

async function read(store: Store): Promise<Stored<OpenUploads> | null> {
  const found = await readRecord<OpenUploads>(store, OPEN_UPLOADS_KEY);
  if (found === null || isOpenUploads(found.value)) return found;
  throw new StoreError('integrity', `${OPEN_UPLOADS_KEY} is not the list of open uploads`);
}

const NONE: Open = { sessions: {}, nameless: [] };

const openIn = ({ sessions, nameless = [] }: OpenUploads): Open => ({ sessions, nameless });

/** Writes the list as `change` makes it, over the token read; false when other writers came first every time. */
async function rewrite(store: Store, change: (open: Open) => Open): Promise<boolean> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const found = await read(store);
    const before = found === null ? NONE : openIn(found.value);
    const open = change(before);
    if (open === before) return true;
    const value: OpenUploads = { version: 1, ...open };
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
  const add = (open: Open): Open => ({ ...open, sessions: { ...open.sessions, [id]: expiresAt } });
  if (!(await rewrite(store, add))) throw storeBusy();
}

function withoutSession(open: Open, id: string): Open {
  if (!Object.hasOwn(open.sessions, id)) return open;
  const { [id]: _ended, ...sessions } = open.sessions;
  return { ...open, sessions };
}

function withoutNameless(open: Open, uploadId: string): Open {
  const nameless = open.nameless.filter((each) => each.uploadId !== uploadId);
  return nameless.length === open.nameless.length ? open : { ...open, nameless };
}

/** Strikes out an upload that the store has joined or dropped; best effort, as a later sweep finds it too. */
export async function noteEnded(store: Store, id: string): Promise<void> {
  await rewrite(store, (open) => withoutSession(open, id)).catch(() => false);
}

/** Drops an upload at the store; false when it may still be there. One the store does not know is gone. */
async function isDropped(store: Store & MultipartStore, key: string, uploadId: string): Promise<boolean> {
  try {
    await store.abortMultipart(key, uploadId);
    return true;
  } catch (error) {
    return error instanceof MultipartUploadGone;
  }
}

/** Drops the parts of a session at the store. One that cannot be dropped now stays written down for a sweep. */
export async function dropStoreUpload(store: Store, { id, key, storeUploadId }: UploadSessionRecord): Promise<void> {
  if (storeUploadId === undefined || !hasMultipart(store)) return;
  if (await isDropped(store, key, storeUploadId)) await noteEnded(store, id);
}

/**
 * Writes an upload down that was begun for this session and is not named by it, as far as anybody knows: a sweep drops
 * it once the session is over its time. Best effort, as the request it was begun for has failed already.
 */
export async function noteNameless(store: Store, session: UploadSessionRecord, uploadId: string): Promise<void> {
  const { key, expiresAt } = session;
  const add = (open: Open): Open => ({ ...open, nameless: [...open.nameless, { key, uploadId, expiresAt }] });
  await rewrite(store, add).catch(() => false);
}

/** Drops an upload that another one of the same session came before; written down when it cannot be dropped now. */
export async function dropNameless(
  store: Store & MultipartStore,
  session: UploadSessionRecord,
  uploadId: string,
): Promise<void> {
  if (!(await isDropped(store, session.key, uploadId))) await noteNameless(store, session, uploadId);
}

const EXPIRED = { code: 'UPLOAD_EXPIRED', message: 'The upload session expired; start the upload again.' };

/**
 * Ends one upload whose session is over its time. The session is closed first, so that no part comes meanwhile. That
 * the session is complete says that the file is stored, not that this upload's parts are gone.
 */
async function endAbandoned({ site: { store }, settings }: UploadContext, id: string): Promise<void> {
  const found = await readSession(store, id);
  if (found === null) return noteEnded(store, id);
  if (found.value.state === 'open') {
    if (!isExpired(found.value, settings.now())) return;
    const closed = await updateSession(store, found, { state: 'aborted', outcome: EXPIRED }, settings.now());
    if (closed === null) return;
  }
  if (found.value.storeUploadId === undefined) return noteEnded(store, id);
  await dropStoreUpload(store, found.value);
}

async function endNameless(store: Store & MultipartStore, { key, uploadId }: Nameless): Promise<void> {
  if (await isDropped(store, key, uploadId)) await rewrite(store, (open) => withoutNameless(open, uploadId));
}

/** What a sweep has to do now: one step for each upload whose time is over. */
function stepsFor(context: UploadContext, store: Store & MultipartStore, { sessions, nameless }: Open) {
  const isOver = (expiresAt: string) => Date.parse(expiresAt) <= context.settings.now();
  const abandoned = Object.keys(sessions).filter((id) => isOver(sessions[id]!));
  return [
    ...abandoned.map((id) => () => endAbandoned(context, id)),
    ...nameless.filter(({ expiresAt }) => isOver(expiresAt)).map((each) => () => endNameless(store, each)),
  ];
}

/** By storage: when its list was last looked at by this process, and where in it the next look begins. */
const sweeps = new Map<string, { at: number; next: number }>();

/**
 * Ends what was abandoned, unless this process looked in the last ten minutes. One that cannot be ended is left to a
 * later look and holds up no other: each look goes on where the one before ended. Never throws.
 */
export async function sweepUploadsNow(context: UploadContext): Promise<void> {
  const { store, storage } = context.site;
  const now = context.settings.now();
  const last = sweeps.get(storage) ?? { at: -Infinity, next: 0 };
  if (!hasMultipart(store) || now - last.at < SWEEP_EVERY_MS) return;
  sweeps.set(storage, { at: now, next: last.next });
  const found = await read(store).catch(() => null);
  if (found === null) return;
  const steps = stepsFor(context, store, openIn(found.value));
  const from = last.next < steps.length ? last.next : 0;
  for (const end of steps.slice(from, from + ENDED_AT_ONCE)) await end().catch(() => {});
  sweeps.set(storage, { at: now, next: from + ENDED_AT_ONCE });
}

// Committing a request to the catalog journal (docs/contracts/media-catalog.md §3.1). One create-only write of
// the next entry is the commit point; the store's answer to it (created, exists, or none) is never the answer to
// the caller. The caller is answered only from the replayed journal: the first record of its request id. So a lost
// reply, a retry, two processes with one request and two requests that race for one id all get one answer each.
import { CatalogError } from '../errors.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import { type AdmittedRequest, type CommitRequest, admit } from './admission.js';
import { readEpoch } from './chain.js';
import { startJournal } from './first-epoch.js';
import { raiseHead } from './head.js';
import { EPOCH_KEY, entryKey } from './keys.js';
import { refusal } from './refusals.js';
import { applyEntry } from './replay.js';
import { JSON_TYPE, recordBytes } from './stored.js';
import type { CatalogEntry, CatalogScope, CatalogState, VoidReason } from './types.js';
import type { JournalReader, JournalView } from './view.js';

/** The answer to a committed request: its first record in the journal. */
export type CommitAnswer = { result: 'applied'; seq: number } | { result: 'void'; reason: VoidReason; seq: number };

/** Runs a commit inside the scope's state lease; the default runs it as it is. */
export type Lease = <T>(work: () => Promise<T>) => Promise<T>;

export interface CommitContext {
  store: Store;
  scope: CatalogScope;
  reader: JournalReader;
  now: () => Date;
  lease: Lease;
}

/** How often a writer that keeps losing the next sequence to other writers tries again. */
const MAX_ROUNDS = 10_000;
/** How often an entry whose write had no answer is written again after a read found it missing. */
const MAX_RESENDS = 5;

type Ready = JournalView & { epoch: NonNullable<JournalView['epoch']> };

function requireReadable(view: JournalView): asserts view is Ready {
  if (view.failure) {
    const message = `The catalog journal cannot be read past entry ${view.state.seq}: ${view.failure.message}`;
    throw new CatalogError('CATALOG_INTEGRITY', message, { seq: view.state.seq });
  }
  if (view.epoch === null) throw new CatalogError('CATALOG_INTEGRITY', `${EPOCH_KEY} is missing`);
}

/** Step 1: the journal brought to its newest entry, started first when the store has none. */
async function currentView(context: CommitContext, admitted: AdmittedRequest): Promise<Ready> {
  let view = await context.reader.read();
  if (view.epoch === null && view.failure === null) {
    await startJournal(context.store, context.scope, admitted.request.at, admitted.request.by);
    view = await context.reader.read();
  }
  requireReadable(view);
  return view;
}

/** Steps 2 and 5: the answer the journal holds for this request, or null when it holds none. */
function answerOf(state: CatalogState, { request }: AdmittedRequest): CommitAnswer | null {
  const record = Object.hasOwn(state.requests, request.id) ? state.requests[request.id] : undefined;
  if (!record) return null;
  if (record.payload !== request.payload) {
    throw new CatalogError('CATALOG_REQUEST_REUSED', 'This request id was used by another request.', {
      request: request.id,
      seq: record.seq,
    });
  }
  return record.result === 'applied'
    ? { result: 'applied', seq: record.seq }
    : { result: 'void', reason: record.reason!, seq: record.seq };
}

/** Step 3: the next entry, checked against the state it follows; a request that would be void is refused. */
function nextEntry(view: Ready, { request, changes }: AdmittedRequest): CatalogEntry {
  const { state } = view;
  const entry: CatalogEntry = {
    schema: 'catalog-entry/1',
    scope: state.scope,
    epoch: view.epoch.epoch,
    seq: state.seq + 1,
    prev: view.last,
    request,
    job: null,
    changes,
  };
  let next;
  try {
    next = applyEntry(state, entry, view.last);
  } catch (error) {
    if (error instanceof CatalogIntegrityError) throw new CatalogError('CATALOG_REQUEST_INVALID', error.message);
    throw error;
  }
  const record = next.requests[request.id]!;
  if (record.result === 'void') throw refusal(state, entry, record.reason!);
  return entry;
}

/** Step 4: writes the entry create-only. Without an answer the key is read, and a missing entry written again. */
async function writeEntry(store: Store, entry: CatalogEntry): Promise<void> {
  const key = entryKey(entry.epoch, entry.seq);
  const bytes = recordBytes(entry);
  for (let resend = 0; ; resend += 1) {
    try {
      await store.putCreateOnly(key, bytes, JSON_TYPE);
      return;
    } catch (error) {
      if (!(error instanceof StoreError) || error.kind !== 'ambiguous' || resend >= MAX_RESENDS) throw error;
      if ((await store.get(key)).status === 'ok') return;
    }
  }
}

/** Step 6: still inside the lease, the journal must still live where this writer wrote it. */
async function requireSameEpoch(context: CommitContext, epoch: string): Promise<void> {
  let current;
  try {
    current = (await readEpoch(context.store, context.scope))?.epoch.epoch;
  } catch (error) {
    if (!(error instanceof CatalogIntegrityError)) throw error;
    throw new CatalogError('CATALOG_INTEGRITY', error.message);
  }
  if (current !== epoch) {
    throw new CatalogError('STORAGE_MOVED', "The catalog's storage moved. Send the request again, with the same id.");
  }
}

async function commitLeased(context: CommitContext, admitted: AdmittedRequest): Promise<CommitAnswer> {
  let view: Ready = await currentView(context, admitted);
  const { epoch } = view.epoch;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const answer = answerOf(view.state, admitted);
    if (answer) {
      await requireSameEpoch(context, epoch);
      await raiseHead(context.store, epoch, view.state.seq);
      return answer;
    }
    await writeEntry(context.store, nextEntry(view, admitted));
    const read = await context.reader.read();
    requireReadable(read);
    view = read;
    if (view.epoch.epoch !== epoch) throw new CatalogError('STORAGE_MOVED', "The catalog's storage moved.");
  }
  throw new CatalogError('CATALOG_BUSY', 'Other writers kept taking the next entry. Send the request again.');
}

/** Commits `request` (contract §3.1): admitted at the server's clock, then written and answered in the lease. */
export async function commit(context: CommitContext, request: CommitRequest): Promise<CommitAnswer> {
  const admitted = admit(request, context.now());
  return context.lease(() => commitLeased(context, admitted));
}

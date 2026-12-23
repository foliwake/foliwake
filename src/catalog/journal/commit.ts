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
import { prepareJournal, startJournal } from './first-epoch.js';
import { raiseHead } from './head.js';
import { entryKey } from './keys.js';
import { refusal } from './refusals.js';
import type { Replay } from './replay.js';
import { JSON_TYPE, getChecked, recordBytes } from './stored.js';
import type { CatalogEntry, CatalogScope, VoidReason } from './types.js';
import type { JournalReader, LiveJournal } from './view.js';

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
  /** How many next sequences a writer may lose to other writers before it answers CATALOG_BUSY. */
  maxLost: number;
}

/** How often in a row an entry whose write had no answer, and that a read then found missing, is sent again. */
const MAX_RESENDS = 5;

/** One step of a commit, decided on the replay: the answer, or the entry to write next. */
type Step = { answer: CommitAnswer; seq: number; epoch: string } | { entry: CatalogEntry };

/** Stops the reader with a failure found outside it, and the caller's error for it. */
function stopWith(context: CommitContext, error: CatalogIntegrityError, details: Record<string, unknown> = {}) {
  const failure = context.reader.fail(error);
  return new CatalogError('CATALOG_INTEGRITY', failure.message, details);
}

/** Refused before a write to the store: a reader stopped by any operation stops every writer. */
function requireRunning(context: CommitContext): void {
  const { failure } = context.reader;
  if (failure) throw new CatalogError('CATALOG_INTEGRITY', `The catalog journal is damaged: ${failure.message}`);
}

function integrity(failure: CatalogIntegrityError, seq: number): CatalogError {
  const message = `The catalog journal cannot be read past entry ${seq}: ${failure.message}`;
  return new CatalogError('CATALOG_INTEGRITY', message, { seq });
}

/** Steps 2 and 5: the answer the journal holds for this request, or null when it holds none. */
function answerOf(replay: Replay, { request }: AdmittedRequest): CommitAnswer | null {
  const record = replay.request(request.id);
  if (!record) return null;
  if (record.payload !== request.payload) {
    const details = { request: request.id, seq: record.seq };
    throw new CatalogError('CATALOG_REQUEST_REUSED', 'This request id was used by another request.', details);
  }
  return record.result === 'applied'
    ? { result: 'applied', seq: record.seq }
    : { result: 'void', reason: record.reason!, seq: record.seq };
}

/** Step 3: the next entry, judged by replay against the state it follows; one that would be void is refused. */
function nextEntry(replay: Replay, epoch: string, { request, changes }: AdmittedRequest): CatalogEntry {
  const seq = replay.seq + 1;
  const { scope, last: prev } = replay;
  const candidate: CatalogEntry = { schema: 'catalog-entry/1', scope, epoch, seq, prev, request, job: null, changes };
  try {
    const { outcome } = replay.judge(candidate);
    if (outcome.result === 'void') throw refusal(candidate, outcome);
  } catch (error) {
    if (error instanceof CatalogIntegrityError) throw new CatalogError('CATALOG_REQUEST_INVALID', error.message);
    throw error;
  }
  return candidate;
}

/** Steps 2, 3 and 5 on the journal as it is now; `lost` counts the sequences other writers took first. */
function stepOn(live: LiveJournal, context: CommitContext, admitted: AdmittedRequest, lost: number): Step {
  if (live.failure) throw integrity(live.failure, live.replay.seq);
  if (live.epoch === null) throw new StoreError('unavailable', 'The catalog journal is not started yet.');
  const answer = answerOf(live.replay, admitted);
  if (answer) return { answer, seq: live.replay.seq, epoch: live.epoch.epoch };
  if (lost >= context.maxLost) {
    throw new CatalogError('CATALOG_BUSY', 'Other writers kept taking the next entry. Send the request again.');
  }
  return { entry: nextEntry(live.replay, live.epoch.epoch, admitted) };
}

/**
 * Step 4: one create-only write of the entry. Without an answer the key is read: present (whoever wrote it) or
 * missing. A missing entry is not sent again from here: the commit goes back through the reader, and so through its
 * trust interval, and writes the same entry again only if it is still the next one.
 */
async function writeEntry(context: CommitContext, entry: CatalogEntry): Promise<'written' | 'unsettled'> {
  const key = entryKey(entry.epoch, entry.seq);
  requireRunning(context);
  try {
    await context.store.putCreateOnly(key, recordBytes(entry), JSON_TYPE);
    return 'written';
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'ambiguous') throw error;
    return (await settledRead(context, key)).status === 'ok' ? 'written' : 'unsettled';
  }
}

/** The read that settles a write without an answer; damaged bytes there stop the reader. */
async function settledRead(context: CommitContext, key: string) {
  try {
    return await getChecked(context.store, key);
  } catch (error) {
    if (error instanceof CatalogIntegrityError) throw stopWith(context, error, { key });
    throw error;
  }
}

/** Step 6: still inside the lease, the journal must still live where this writer wrote it. */
async function requireSameEpoch(context: CommitContext, epoch: string): Promise<void> {
  let current;
  try {
    current = (await readEpoch(context.store, context.scope))?.epoch.epoch;
  } catch (error) {
    if (!(error instanceof CatalogIntegrityError)) throw error;
    throw stopWith(context, error);
  }
  if (current !== epoch) {
    throw new CatalogError('STORAGE_MOVED', "The catalog's storage moved. Send the request again, with the same id.");
  }
}

/**
 * The first request of a store without a journal: judged against a prepared opening before anything is written,
 * so a request that would be refused leaves the store as it was. Another writer may start the journal first; the
 * caller then follows the journal `epoch.json` names.
 */
async function startFor(context: CommitContext, admitted: AdmittedRequest): Promise<void> {
  const { request } = admitted;
  let prepared;
  try {
    prepared = prepareJournal(context.scope, request.at, request.by);
  } catch (error) {
    if (error instanceof CatalogIntegrityError) throw new CatalogError('CATALOG_REQUEST_INVALID', error.message);
    throw error;
  }
  nextEntry(prepared.replay, prepared.opening.epoch, admitted);
  // Right before each write of the new journal: a stopped reader refuses it, and a reader that has seen a journal
  // meanwhile (another request of this process started one) makes this one follow that journal instead.
  const mayWrite = () => {
    requireRunning(context);
    return !context.reader.sawMarker;
  };
  try {
    await startJournal(context.store, prepared, mayWrite);
  } catch (error) {
    if (error instanceof CatalogIntegrityError) throw stopWith(context, error);
    throw error;
  }
}

/** A writer that wrote under one epoch and now finds another: the journal's storage moved meanwhile. */
function requireUnmoved(wrote: string | null, now: string): void {
  if (wrote !== null && wrote !== now) throw new CatalogError('STORAGE_MOVED', "The catalog's storage moved.");
}

async function commitLeased(context: CommitContext, admitted: AdmittedRequest): Promise<CommitAnswer> {
  const empty = await context.reader.inspect((live) => {
    if (live.failure) throw integrity(live.failure, live.replay.seq);
    return live.epoch === null;
  });
  if (empty) await startFor(context, admitted);
  let epoch: string | null = null;
  let unsettled = 0;
  for (let lost = 0; ;) {
    // Every attempt, a resend after a write without an answer included, goes through the reader's trust interval.
    const step = await context.reader.inspect((live) => stepOn(live, context, admitted, lost));
    if ('answer' in step) {
      requireUnmoved(epoch, step.epoch);
      await requireSameEpoch(context, step.epoch);
      await raiseHead(context.store, step.epoch, step.seq, () => context.reader.failure === null);
      return step.answer;
    }
    requireUnmoved(epoch, step.entry.epoch);
    epoch = step.entry.epoch;
    if ((await writeEntry(context, step.entry)) === 'written') {
      lost += 1;
      unsettled = 0;
    } else if (++unsettled > MAX_RESENDS) {
      throw new StoreError('ambiguous', `${entryKey(step.entry.epoch, step.entry.seq)}: written without an answer`);
    }
  }
}

/** Commits `request` (contract §3.1): admitted at the server's clock, then written and answered in the lease. */
export async function commit(context: CommitContext, request: CommitRequest): Promise<CommitAnswer> {
  const admitted = admit(request, context.now());
  return context.lease(() => commitLeased(context, admitted));
}

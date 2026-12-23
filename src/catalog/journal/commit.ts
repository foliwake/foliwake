// Committing a request to the catalog journal (docs/contracts/media-catalog.md §3.1). One create-only write of
// the next entry is the commit point; the store's answer to it (created, exists, or none) is never the answer to
// the caller. The caller is answered only from the replayed journal: the first record of its request id. So a lost
// reply, a retry, two processes with one request and two requests that race for one id all get one answer each.
import { CatalogError } from '../errors.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { StoreError } from '../../store/errors.js';
import { type AdmittedRequest, type CommitRequest, admit } from './admission.js';
import { prepareJournal, startJournal } from './first-epoch.js';
import { EPOCH_KEY, entryKey } from './keys.js';
import { refusal } from './refusals.js';
import type { Replay } from './replay.js';
import { recordBytes } from './stored.js';
import { digestBytes } from '../../shared/canonical.js';
import type { CatalogEntry, CatalogScope, VoidReason } from './types.js';
import type { JournalReader, LiveJournal } from './view.js';

/** The answer to a committed request: its first record in the journal. */
export type CommitAnswer = { result: 'applied'; seq: number } | { result: 'void'; reason: VoidReason; seq: number };

/** Runs a commit inside the scope's state lease; the default runs it as it is. */
export type Lease = <T>(work: () => Promise<T>) => Promise<T>;

export interface CommitContext {
  scope: CatalogScope;
  /** The reader: its queue runs the whole commit, and its guarded store is the only way to the store. */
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
 * Step 4: one create-only write of the entry, never at a sequence this reader confirmed. What the store answers is
 * recorded with the reader: `created`, these bytes are at that sequence; `exists`, or no answer and a read finds an
 * entry, that entry (read through the one parser of stored entries). A missing entry after no answer is not sent
 * again from here: the commit goes back through the reader, and so through its trust interval.
 */
async function writeEntry(reader: JournalReader, entry: CatalogEntry): Promise<'written' | 'unsettled'> {
  const { epoch, seq } = entry;
  if (reader.isConfirmed(seq)) {
    throw reader.fail(
      new CatalogIntegrityError(`${entryKey(epoch, seq)} was confirmed before; it is not written again`),
    );
  }
  const bytes = recordBytes(entry);
  try {
    const written = await reader.store.putCreateOnly(entryKey(epoch, seq), bytes);
    if (written.status === 'created') {
      reader.confirm(epoch, seq, digestBytes(bytes));
      return 'written';
    }
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'ambiguous') throw error;
  }
  const found = await reader.store.entry(epoch, seq);
  if (found === null) return 'unsettled';
  reader.confirm(epoch, seq, found.digest);
  return 'written';
}

/**
 * Step 6: still inside the lease, the journal must still live where this writer read it: `epoch.json` byte for byte
 * as the reader read it. Another valid epoch means the storage moved; the same epoch with another record, or no
 * `epoch.json` at all, is damage.
 */
async function requireSameEpoch(context: CommitContext, epoch: string): Promise<void> {
  const { reader } = context;
  const found = await reader.store.marker(context.scope);
  if (found === null) {
    throw reader.fail(new CatalogIntegrityError(`${EPOCH_KEY} is missing at the last check of a commit`));
  }
  if (found.digest === reader.markerDigest) return;
  if (found.epoch.epoch === epoch) {
    throw reader.fail(new CatalogIntegrityError(`${EPOCH_KEY} names epoch ${epoch} with another record than it did`));
  }
  throw new CatalogError('STORAGE_MOVED', "The catalog's storage moved. Send the request again, with the same id.");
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
  // A reader that knows of a journal (it read or wrote an `epoch.json`) never starts another; a stopped one refuses
  // in the guarded store before any write.
  const { reader } = context;
  await startJournal(
    reader.store,
    prepared,
    () => !reader.sawMarker,
    () => reader.noteMarker(),
  );
}

/** A writer that wrote under one epoch and now finds another: the journal's storage moved meanwhile. */
function requireUnmoved(wrote: string | null, now: string): void {
  if (wrote !== null && wrote !== now) throw new CatalogError('STORAGE_MOVED', "The catalog's storage moved.");
}

/** The steps of a commit, all inside the reader's queue: nothing else of this reader runs meanwhile. */
async function commitAlone(context: CommitContext, admitted: AdmittedRequest): Promise<CommitAnswer> {
  const { reader } = context;
  const first = await reader.current();
  if (first.failure) throw integrity(first.failure, first.replay.seq);
  if (first.epoch === null) await startFor(context, admitted);
  let epoch: string | null = null;
  let unsettled = 0;
  for (let lost = 0; ;) {
    // Every attempt, a resend after a write without an answer included, goes through the reader's trust interval.
    const step = stepOn(await reader.current(), context, admitted, lost);
    if ('answer' in step) {
      requireUnmoved(epoch, step.epoch);
      await requireSameEpoch(context, step.epoch);
      return step.answer;
    }
    requireUnmoved(epoch, step.entry.epoch);
    epoch = step.entry.epoch;
    if ((await writeEntry(reader, step.entry)) === 'written') {
      lost += 1;
      unsettled = 0;
    } else if (++unsettled > MAX_RESENDS) {
      throw new StoreError('ambiguous', `${entryKey(step.entry.epoch, step.entry.seq)}: written without an answer`);
    }
  }
}

/** A commit's integrity failures as the caller's error; the guarded store or `fail` has stopped the reader. */
async function commitLeased(context: CommitContext, admitted: AdmittedRequest): Promise<CommitAnswer> {
  try {
    return await context.reader.exclusive(() => commitAlone(context, admitted));
  } catch (error) {
    if (!(error instanceof CatalogIntegrityError)) throw error;
    const failure = context.reader.fail(error);
    throw new CatalogError('CATALOG_INTEGRITY', `The catalog journal is damaged: ${failure.message}`);
  }
}

/** Commits `request` (contract §3.1): admitted at the server's clock, then written and answered in the lease. */
export async function commit(context: CommitContext, request: CommitRequest): Promise<CommitAnswer> {
  const admitted = admit(request, context.now());
  return context.lease(() => commitLeased(context, admitted));
}

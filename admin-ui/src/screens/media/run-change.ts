// One change of the catalog, to its end. An answer can be lost on the way (a dropped connection, a server that ran out
// of time) while the change is saved: then the catalog is asked what became of the request before anything is said, and
// what stays unknown can only be sent again with the same request id, which applies it at most once.
import { ApiError } from '../../api/api-error';
import type { MediaChange, MediaItem, MediaRequest } from '../../api/media-types';

export type ChangeOutcome =
  /** `item` is null when the change is saved but the picture could not be read since. */
  | { kind: 'saved'; outcome: MediaChange['outcome']; item: MediaItem | null }
  /** Nothing was changed, or the message says what was. `retry`: the same request may be sent again. */
  | { kind: 'refused'; code: string; message: string; retry: boolean }
  | { kind: 'unknown'; message: string };

export interface ChangeCalls {
  send(): Promise<MediaChange>;
  /** What became of the request (`media.request`). */
  ask(): Promise<MediaRequest>;
  /** The picture the change is about, as it is now. */
  read(): Promise<MediaItem>;
}

/** Refusals that pass: another writer holds the site, or its storage just moved. */
const PASSING: ReadonlySet<string> = new Set(['STATE_LOCKED', 'STORAGE_MOVED', 'RATE_LIMITED']);
/** The catalog itself is stopped: sending again cannot help. */
const STOPPED: ReadonlySet<string> = new Set(['CATALOG_INTEGRITY', 'CATALOG_ROOT_UNSUPPORTED', 'CATALOG_ROOT_CHANGED']);

export const isStopped = (code: string): boolean => STOPPED.has(code);

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whether an error leaves open what became of the change. */
function isLost(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  if (PASSING.has(error.code) || STOPPED.has(error.code)) return false;
  return error.code === 'CATALOG_BUSY' || error.status === 0 || error.status >= 500;
}

/** The bytes did not arrive, so the change that names them was never sent. */
class NotSent extends Error {}

/** For the upload before a change: its failure leaves nothing open. */
export function notSent(error: unknown): never {
  throw new NotSent(textOf(error));
}

function refusedBy(error: ApiError): ChangeOutcome {
  return { kind: 'refused', code: error.code, message: error.message, retry: PASSING.has(error.code) };
}

const VOID_TEXT = 'The catalog did not take this change. Open the picture again and repeat it.';

async function afterLoss(error: unknown, { ask, read }: ChangeCalls): Promise<ChangeOutcome> {
  const found = await ask().catch(() => null);
  if (found?.state === 'applied') {
    return { kind: 'saved', outcome: 'changed', item: await read().catch(() => null) };
  }
  if (found?.state === 'void') {
    return { kind: 'refused', code: found.reason ?? 'void', message: VOID_TEXT, retry: false };
  }
  return { kind: 'unknown', message: textOf(error) };
}

export async function runChange(calls: ChangeCalls): Promise<ChangeOutcome> {
  try {
    const { outcome, item } = await calls.send();
    return { kind: 'saved', outcome, item };
  } catch (error) {
    if (error instanceof NotSent) return { kind: 'refused', code: 'NOT_SENT', message: error.message, retry: true };
    if (isLost(error)) return afterLoss(error, calls);
    return refusedBy(error as ApiError);
  }
}

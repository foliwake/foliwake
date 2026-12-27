// One change of the catalog, from the person's click to a known outcome: the same state machine for an upload, a
// replacement, a restored version, an edit, a move, and the way into the trash and back.
//
//   ready → storing → sending → saved
//             │          ├────→ refused   known not saved
//             │          └────→ unknown   sent, and nobody knows what became of it
//             ├────→ refused              the bytes did not arrive: the change was never sent
//             └────→ stopped              cancelled before the change was sent
//
// The request id and the whole payload are fixed when the change is made and never change: `run` again sends the very
// same request, which the server applies at most once. Once a change was sent, only an answer about that request ends the
// doubt (its first answer, what `media.request` says of it, or a refusal the catalog decided on its own state). Any
// other failure meanwhile, of the network, of a limit, of a busy site or of the session, leaves it unknown.
import { ApiError } from '../../api/api-error';
import type {
  ChangeInput,
  ChangePayloads,
  ChangeProcedure,
  MediaChange,
  MediaItem,
  MediaRequest,
} from '../../api/media-types';

export type ChangeState =
  | { kind: 'ready' | 'storing' | 'sending' | 'stopped' }
  /** `item` is null when the change is saved but the picture could not be read since. */
  | { kind: 'saved'; outcome: MediaChange['outcome']; item: MediaItem | null }
  /** `retry`: the reason passes, and the same request may be sent again. */
  | { kind: 'refused'; code: string; message: string; retry: boolean }
  | { kind: 'unknown'; message: string };

/** What a change needs of the server. */
export interface ChangeCalls {
  /** Puts the bytes the change names into the site's storage; absent when it brings none. */
  store?(signal: AbortSignal): Promise<void>;
  send(procedure: ChangeProcedure, input: ChangeInput): Promise<MediaChange>;
  /** What became of the request (`media.request`). */
  ask(request: string): Promise<MediaRequest>;
  /** The picture with this name, as it is now. */
  read(item: string): Promise<MediaItem>;
}

/** Refusals that pass: another writer holds the site, its storage just moved, or too many requests. */
const PASSING: ReadonlySet<string> = new Set(['STATE_LOCKED', 'STORAGE_MOVED', 'RATE_LIMITED']);
/**
 * Refusals of a request the catalog looked up first and does not have (docs/contracts/media-catalog.md §3.4, §11), for
 * a reason that would have stopped every earlier try too: the only ones that end the doubt about a request that was
 * sent before. Any other refusal, whatever its status, can come from before the catalog was asked (the session, the site,
 * its storage), or be true only since: a page may show the picture now that did not at the first try
 * (MEDIA_ITEM_IN_USE), and that try may still be saved.
 */
const DECIDED: ReadonlySet<string> = new Set([
  'CATALOG_UNKNOWN_ITEM',
  'CATALOG_ITEM_CHANGED',
  'CATALOG_ITEM_TRASHED',
  'CATALOG_ITEM_EXISTS',
  'CATALOG_NAME_TAKEN',
  'CATALOG_NAME_IS_ALIAS',
  'CATALOG_SAME_PATH',
  'CATALOG_KIND_DIFFERS',
  'CATALOG_SAME_STATE',
  'CATALOG_JOURNAL_FULL',
  'MEDIA_DUPLICATE',
  'MEDIA_FILE_NOT_STORED',
  'MEDIA_NAME_TRASHED',
]);

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown): string => (error instanceof ApiError ? error.code : 'ERROR');

/** Whether the failure of a first send leaves open whether the change was saved. */
function isLost(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  if (PASSING.has(error.code)) return false;
  return error.code === 'CATALOG_BUSY' || error.status === 0 || error.status >= 500;
}

/** Whether the failure says that the catalog did not take this request. */
const isDecided = (error: unknown): boolean => error instanceof ApiError && DECIDED.has(error.code);

const VOID_TEXT = 'The catalog did not take this change. Open the picture again and repeat it.';
const EXPIRED = 'CATALOG_REQUEST_EXPIRED';

const refusal = (error: unknown, retry: boolean): ChangeState => {
  return { kind: 'refused', code: codeOf(error), message: textOf(error), retry };
};

/** What is fixed when the change is made. */
export interface MadeChange<P extends ChangeProcedure = ChangeProcedure> {
  site: string;
  request: string;
  procedure: P;
  payload: ChangePayloads[P];
}

export class ChangeRun {
  readonly input: ChangeInput;
  readonly procedure: ChangeProcedure;
  readonly #calls: ChangeCalls;
  readonly #onState: (state: ChangeState) => void;
  #state: ChangeState = { kind: 'ready' };
  #isStored: boolean;
  /** The change was sent, and its outcome is not known. */
  #isOpen = false;
  #storing: AbortController | null = null;

  constructor(
    { site, request, procedure, payload }: MadeChange,
    calls: ChangeCalls,
    onState: (state: ChangeState) => void = () => {},
  ) {
    this.#calls = calls;
    this.#onState = onState;
    this.procedure = procedure;
    this.input = Object.freeze({ ...structuredClone(payload), site, request });
    this.#isStored = calls.store === undefined;
  }

  get state(): ChangeState {
    return this.#state;
  }

  /** Runs to an outcome: the first time, or again with the very same request. */
  async run(): Promise<ChangeState> {
    if (['storing', 'sending', 'saved', 'stopped'].includes(this.#state.kind)) return this.#state;
    if (!this.#isStored) {
      const failed = await this.#store();
      if (failed !== null) return this.#to(failed);
    }
    this.#to({ kind: 'sending' });
    return this.#to(await this.#send());
  }

  /** Stops a change that was not sent yet; false when it is too late, and the change goes on. */
  stop(): boolean {
    if (this.#isOpen || this.#state.kind === 'sending' || this.#state.kind === 'saved') return false;
    this.#storing?.abort();
    this.#to({ kind: 'stopped' });
    return true;
  }

  #to(state: ChangeState): ChangeState {
    if (this.#state.kind === 'stopped') return this.#state;
    this.#state = state;
    this.#onState(state);
    return state;
  }

  /** Stores the bytes; the state to stay in when they are not there. */
  async #store(): Promise<ChangeState | null> {
    this.#storing = new AbortController();
    this.#to({ kind: 'storing' });
    try {
      await this.#calls.store!(this.#storing.signal);
    } catch (error) {
      return refusal(error, true); // bytes are only sent while no change is open
    }
    if (this.#state.kind === 'stopped') return this.#state;
    this.#isStored = true;
    return null;
  }

  async #send(): Promise<ChangeState> {
    const wasOpen = this.#isOpen;
    this.#isOpen = true;
    try {
      const { outcome, item } = await this.#calls.send(this.procedure, this.input);
      // The first answer of a request sent before is the picture as it was then: somebody may have changed it since.
      const now = wasOpen ? await this.#calls.read(`~${item.id}`).catch(() => null) : item;
      return this.#known({ kind: 'saved', outcome, item: now });
    } catch (error) {
      return this.#afterFailure(error, wasOpen);
    }
  }

  #known(state: ChangeState): ChangeState {
    this.#isOpen = false;
    return state;
  }

  async #afterFailure(error: unknown, wasOpen: boolean): Promise<ChangeState> {
    // The storage does not hold the bytes (any more): the next run brings them again.
    if (codeOf(error) === 'MEDIA_FILE_NOT_STORED' && this.#calls.store) this.#isStored = false;
    const isSettled = wasOpen ? isDecided(error) : !isLost(error);
    if (!isSettled) return this.#afterLoss(error);
    const isPassing = PASSING.has(codeOf(error)) || !this.#isStored;
    return this.#known(refusal(error, isPassing));
  }

  /** Asks the catalog what became of the request; what it cannot say stays unknown. */
  async #afterLoss(error: unknown): Promise<ChangeState> {
    const found = await this.#calls.ask(this.input.request).catch(() => null);
    if (found?.state === 'applied') {
      const name = 'item' in this.input ? this.input.item : (this.input as ChangePayloads['create']).path;
      const item = await this.#calls.read(name).catch(() => null);
      return this.#known({ kind: 'saved', outcome: this.procedure === 'create' ? 'created' : 'changed', item });
    }
    if (found?.state === 'void') {
      return this.#known({ kind: 'refused', code: found.reason ?? 'void', message: VOID_TEXT, retry: false });
    }
    // An id this old is never applied any more, and the catalog has no record of it.
    if (codeOf(error) === EXPIRED && found?.state === 'unknown') return this.#known(refusal(error, false));
    return { kind: 'unknown', message: textOf(error) };
  }
}

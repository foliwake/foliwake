// One recovery of a site at a time, for every place of the dashboard that offers it. What was confirmed is what is
// done: it reads what may go live, asks, and sends exactly those writes; when another one stopped meanwhile, core
// refuses and it asks again. The request goes once; when its answer is lost, it asks what became of the target.
// Pure (no React): test/admin-ui/recovery-run.test.js runs it in node.
import type { CoreOperation } from '../api/core';
import type { EngineStatus, RecoveryAnswer } from '../api/recovery-types';
import type { LiveForSettle } from '../publication-state';
import {
  ASK_AGAIN,
  NO_ANSWER,
  type Outcome,
  cacheOutcome,
  commitOutcome,
  isSettled,
  operationOutcome,
  provenCache,
  refusalOutcome,
  unreadOutcome,
  wasUntouched,
} from './outcome';
import { type RecoveryTarget, keyOf, mayGoLive } from './target';
import { goesLiveText, unnamedPages } from './words';

/** How long the request waits for the cache: a purge that failed often is tried again after a minute at most. */
export const CACHE_WAIT_MS = 75_000;
/** By then the server has answered or given up: it waits up to 60 s for the site, twice, then for the cache. */
export const ANSWER_LIMIT_MS = 120_000 + CACHE_WAIT_MS + 20_000;
export const ASK_EVERY_MS = 2_000;

/** A write of live that was interrupted, and what it brings. `pages`: all of them, when `text` names only some. */
export interface LiveWrite {
  id: string;
  text: string;
  pages: string[] | null;
}

/**
 * `place`: the place on the screen that asked (null: before a reload). The question belongs to it as long as it shows
 * `target`; the focus belongs to it too.
 */
export type RecoveryState =
  | { step: 'ready' }
  | { step: 'checking'; target: RecoveryTarget; place: string | null }
  | { step: 'confirm'; target: RecoveryTarget; place: string | null; writes: LiveWrite[]; isAgain: boolean }
  | { step: 'running'; target: RecoveryTarget; place: string | null; since: number }
  | { step: 'ended'; target: RecoveryTarget; place: string | null; outcome: Outcome };

/** A sent request, kept for a reload of the page. */
export interface SentRecovery {
  target: RecoveryTarget;
  since: number;
}

export interface RecoveryPorts {
  recover: (waitMs: number, liveWrites: string[]) => Promise<RecoveryAnswer>;
  status: () => Promise<EngineStatus>;
  operation: (id: string) => Promise<CoreOperation>;
  /** The live release and the durable state of its cache update; null: nothing is live. */
  live: () => Promise<LiveForSettle | null>;
  keep: { read: () => SentRecovery | null; write: (sent: SentRecovery) => void; clear: () => void };
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const writesOf = (status: EngineStatus): LiveWrite[] =>
  mayGoLive(status).map((write) => ({
    id: write.operation_id,
    text: goesLiveText(write, status),
    pages: unnamedPages(write),
  }));

const errorOf = (error: unknown) => ({
  code: (error as { code?: string }).code ?? 'ERROR',
  message: error instanceof Error ? error.message : String(error),
});

/** No answer of the dashboard's server: the connection broke, or a proxy before it gave up. */
function isLost(error: unknown): boolean {
  const { status, code } = error as { status?: number; code?: string };
  return code === 'NETWORK' || (typeof code === 'string' && /^HTTP_5\d\d$/.test(code) && (status ?? 0) >= 500);
}

/** What the engine recorded about the target now. */
async function look(ports: RecoveryPorts, target: RecoveryTarget): Promise<Outcome | null> {
  if (target.kind === 'cache') return provenCache(target, await ports.live());
  if (target.kind === 'commit') return commitOutcome(await ports.status(), target);
  return operationOutcome(await ports.operation(target.id));
}

/** The same, once it is settled; null: not yet, or not readable now. */
async function settledNow(ports: RecoveryPorts, target: RecoveryTarget): Promise<Outcome | null> {
  const outcome = await look(ports, target).catch(() => null);
  return outcome && isSettled(outcome) ? outcome : null;
}

/** What became of the target after an answer. */
async function judge(ports: RecoveryPorts, target: RecoveryTarget, answer: RecoveryAnswer): Promise<Outcome | null> {
  if (target.kind === 'cache') return cacheOutcome(target, await ports.live(), answer);
  const settled = answer.operations.find((operation) => target.kind === 'operation' && operation.id === target.id);
  return settled ? operationOutcome(settled) : look(ports, target);
}

/** The places on the screen, by what they show; tells the recovery when one is gone. */
function placesOf(onGone: () => void, soon: () => Promise<void>) {
  const places = new Map<string, string>();
  return {
    /** Whether the place is there and still shows this target: a place may be given another one while it stays. */
    has: (place: string | null, target: RecoveryTarget): boolean =>
      place !== null && places.get(place) === keyOf(target),
    show: (target: RecoveryTarget): boolean => [...places.values()].includes(keyOf(target)),
    mount(place: string, target: RecoveryTarget): () => void {
      places.set(place, keyOf(target));
      return () => {
        places.delete(place);
        // A place that takes over in the same render keeps the result.
        void soon().then(onGone);
      };
    },
  };
}

/** What the work shows, and to whom. */
interface Screen {
  state: () => RecoveryState;
  show: (next: RecoveryState) => void;
  has: (place: string | null, target: RecoveryTarget) => boolean;
}

/** One run: the plan, the request, and what became of it. */
function recoveryWork(ports: RecoveryPorts, screen: Screen) {
  function end(target: RecoveryTarget, place: string | null, outcome: Outcome) {
    ports.keep.clear();
    screen.show({ step: 'ended', target, place, outcome });
  }

  /** After a lost answer or a reload: asks until the target is settled, or the server must have given up. */
  async function follow({ target, since }: SentRecovery, place: string | null) {
    screen.show({ step: 'running', target, place, since });
    while (ports.now() < since + ANSWER_LIMIT_MS) {
      const outcome = await settledNow(ports, target);
      if (outcome) return end(target, place, outcome);
      await ports.sleep(ASK_EVERY_MS);
    }
    end(target, place, NO_ANSWER);
  }

  async function refused(error: { code: string; message: string }, sent: SentRecovery, place: string | null) {
    const { target } = sent;
    if (error.code === 'RECOVERY_NOT_CONFIRMED') {
      ports.keep.clear();
      return screen.has(place, target) ? plan(target, place, true) : end(target, place, ASK_AGAIN);
    }
    // Part of the work may be done: what is recorded now comes before the error.
    const now = wasUntouched(error) ? null : await settledNow(ports, target);
    end(target, place, now ?? refusalOutcome(error));
  }

  async function send(target: RecoveryTarget, place: string | null, liveWrites: string[]) {
    const sent = { target, since: ports.now() };
    screen.show({ step: 'running', place, ...sent });
    ports.keep.write(sent);
    let answer: RecoveryAnswer;
    try {
      answer = await ports.recover(CACHE_WAIT_MS, liveWrites);
    } catch (error) {
      return isLost(error) ? follow(sent, place) : refused(errorOf(error), sent, place);
    }
    // The answer came, but what it did to the target may need one more read: lost, it is asked for again.
    const outcome = await judge(ports, target, answer).catch(() => null);
    return outcome ? end(target, place, outcome) : follow(sent, place);
  }

  /** Reads what may go live and asks, or sends at once when nothing can. */
  async function plan(target: RecoveryTarget, place: string | null, isAgain: boolean): Promise<void> {
    const asked: RecoveryState = { step: 'checking', target, place };
    screen.show(asked);
    const read = await ports.status().then(
      (status) => ({ writes: writesOf(status) }),
      (error: unknown) => ({ reason: errorOf(error).message }),
    );
    if (screen.state() !== asked) return; // withdrawn while it was read
    if ('reason' in read) return end(target, place, unreadOutcome(read.reason));
    if (read.writes.length > 0) return screen.show({ step: 'confirm', target, place, writes: read.writes, isAgain });
    return send(target, place, []);
  }

  return { plan, send, follow };
}

export type Recovery = ReturnType<typeof createRecovery>;

export function createRecovery(ports: RecoveryPorts) {
  let state: RecoveryState = { step: 'ready' };
  const views = new Set<() => void>();
  const show = (next: RecoveryState) => {
    state = next;
    for (const view of views) view();
  };

  /** A question nobody can answer any more is withdrawn; a result nobody shows is forgotten. */
  const places = placesOf(
    () => {
      const isAsking = state.step === 'checking' || state.step === 'confirm';
      if (isAsking && 'place' in state && !places.has(state.place, state.target)) show({ step: 'ready' });
      if (state.step === 'ended' && !places.show(state.target)) show({ step: 'ready' });
    },
    () => ports.sleep(0),
  );

  const { plan, send, follow } = recoveryWork(ports, { state: () => state, show, has: places.has });

  return {
    state: () => state,
    subscribe(view: () => void): () => void {
      views.add(view);
      return () => views.delete(view);
    },
    mount: places.mount,
    /** Asks what may go live, then sends, or waits for a yes. A second click while anything is open does nothing. */
    async start(target: RecoveryTarget, place: string): Promise<void> {
      if (state.step === 'ready' || state.step === 'ended') await plan(target, place, false);
    },
    /** Sends exactly the writes that were shown. */
    async confirm(): Promise<void> {
      if (state.step !== 'confirm') return;
      const { target, place, writes } = state;
      await send(
        target,
        place,
        writes.map((write) => write.id),
      );
    },
    cancel(): void {
      if (state.step === 'confirm') show({ step: 'ready' });
    },
    /** Forgets a result (Dismiss). */
    forget(): void {
      if (state.step === 'ended') show({ step: 'ready' });
    },
    /** After a reload: follows the request this tab sent before it. */
    async resume(): Promise<void> {
      const sent = state.step === 'ready' ? ports.keep.read() : null;
      if (!sent) return;
      if (ports.now() < sent.since + ANSWER_LIMIT_MS) await follow(sent, null);
      else ports.keep.clear();
    },
  };
}

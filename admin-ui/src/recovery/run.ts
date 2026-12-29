// One recovery of a site at a time, for every place of the dashboard that offers it. It reads first what may go
// live and asks before it does; sends the request once; and when the answer is lost, it asks what became of the
// target instead of sending again. Pure (no React): test/admin-ui/recovery-run.test.js runs it in node.
import type { CoreOperation } from '../api/core';
import type { EngineOperation, EngineStatus, RecoveryAnswer } from '../api/recovery-types';
import { isActive, isStopped } from '../operation-state';
import { type Outcome, cacheOutcome, commitOutcome, noAnswer, operationOutcome, refusalOutcome } from './outcome';
import { type RecoveryTarget, commitOf, isOpen, mayGoLive } from './target';

/** How long the request waits for the cache: a purge that failed often is tried again after a minute at most. */
export const CACHE_WAIT_MS = 75_000;
/** By then the server has answered or given up: it waits up to 60 s for the site, then for the cache. */
export const ANSWER_LIMIT_MS = 60_000 + CACHE_WAIT_MS + 20_000;
export const ASK_EVERY_MS = 2_000;

/** What finishing may bring live: the commits, or why they could not be read. */
export interface GoesLive {
  commits: EngineOperation[];
  unread: string | null;
}

export type RecoveryState =
  | { step: 'ready' }
  | { step: 'checking'; target: RecoveryTarget }
  | { step: 'confirm'; target: RecoveryTarget; goesLive: GoesLive }
  | { step: 'running'; target: RecoveryTarget; since: number }
  | { step: 'ended'; target: RecoveryTarget; outcome: Outcome };

/** A sent request, kept for a reload of the page. */
export interface SentRecovery {
  target: RecoveryTarget;
  since: number;
}

export interface RecoveryPorts {
  recover: (waitMs: number) => Promise<RecoveryAnswer>;
  status: () => Promise<EngineStatus>;
  operation: (id: string) => Promise<CoreOperation>;
  /** Whether live still waits for its cache update. */
  cacheWaits: () => Promise<boolean>;
  keep: { read: () => SentRecovery | null; write: (sent: SentRecovery) => void; clear: () => void };
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const errorOf = (error: unknown) => ({
  code: (error as { code?: string }).code ?? 'ERROR',
  message: error instanceof Error ? error.message : String(error),
});

/** No answer of the dashboard's server: the connection broke, or a proxy before it gave up. */
function isLost(error: unknown): boolean {
  const { status, code } = error as { status?: number; code?: string };
  return code === 'NETWORK' || (typeof code === 'string' && /^HTTP_5\d\d$/.test(code) && (status ?? 0) >= 500);
}

/** What became of the target after an answer. */
async function judge(ports: RecoveryPorts, target: RecoveryTarget, answer: RecoveryAnswer): Promise<Outcome> {
  if (target.kind === 'cache') return cacheOutcome(answer);
  if (target.kind === 'commit') return commitOutcome(await ports.status(), target, answer.engine.interrupted > 0);
  const settled = answer.operations.find((operation) => operation.id === target.id);
  return settled ? operationOutcome(settled, true) : operationOutcome(await ports.operation(target.id), false);
}

/** Asks what became of the target; null: it still looks unfinished. */
async function ask(ports: RecoveryPorts, target: RecoveryTarget): Promise<Outcome | null> {
  if (target.kind === 'cache') {
    return (await ports.cacheWaits()) ? null : { kind: 'done', text: 'Cache update complete.' };
  }
  if (target.kind === 'commit') {
    const status = await ports.status();
    const commit = commitOf(status, target);
    return commit && isOpen(commit) ? null : commitOutcome(status, target, true);
  }
  const operation = await ports.operation(target.id);
  return isStopped(operation) || isActive(operation) ? null : operationOutcome(operation, true);
}

async function readGoesLive(ports: RecoveryPorts): Promise<GoesLive> {
  try {
    return { commits: mayGoLive(await ports.status()), unread: null };
  } catch (error) {
    return { commits: [], unread: errorOf(error).message };
  }
}

export type Recovery = ReturnType<typeof createRecovery>;

export function createRecovery(ports: RecoveryPorts) {
  let state: RecoveryState = { step: 'ready' };
  const views = new Set<() => void>();
  const show = (next: RecoveryState) => {
    state = next;
    for (const view of views) view();
  };

  function end(target: RecoveryTarget, outcome: Outcome) {
    ports.keep.clear();
    show({ step: 'ended', target, outcome });
  }

  /** After a lost answer or a reload: asks until the target is settled, or the server must have given up. */
  async function follow({ target, since }: SentRecovery) {
    show({ step: 'running', target, since });
    while (ports.now() < since + ANSWER_LIMIT_MS) {
      const outcome = await ask(ports, target).catch(() => null);
      if (outcome) return end(target, outcome);
      await ports.sleep(ASK_EVERY_MS);
    }
    end(target, noAnswer());
  }

  async function send(target: RecoveryTarget) {
    const sent = { target, since: ports.now() };
    show({ step: 'running', ...sent });
    ports.keep.write(sent);
    let answer: RecoveryAnswer;
    try {
      answer = await ports.recover(CACHE_WAIT_MS);
    } catch (error) {
      return isLost(error) ? follow(sent) : end(target, refusalOutcome(errorOf(error)));
    }
    // The answer came, but what it did to the target may need one more read: lost, it is asked for again.
    const outcome = await judge(ports, target, answer).catch(() => null);
    return outcome ? end(target, outcome) : follow(sent);
  }

  return {
    state: () => state,
    subscribe(view: () => void): () => void {
      views.add(view);
      return () => views.delete(view);
    },
    /** Asks what may go live, then sends, or waits for a yes. A second click while anything is open does nothing. */
    async start(target: RecoveryTarget): Promise<void> {
      if (state.step !== 'ready' && state.step !== 'ended') return;
      show({ step: 'checking', target });
      const goesLive = await readGoesLive(ports);
      if (goesLive.commits.length > 0 || goesLive.unread !== null) show({ step: 'confirm', target, goesLive });
      else await send(target);
    },
    async confirm(): Promise<void> {
      if (state.step === 'confirm') await send(state.target);
    },
    cancel(): void {
      if (state.step === 'confirm') show({ step: 'ready' });
    },
    /** Forgets a result that no place shows any more. */
    forget(): void {
      if (state.step === 'ended') show({ step: 'ready' });
    },
    /** After a reload: follows the request this tab sent before it. */
    async resume(): Promise<void> {
      const sent = state.step === 'ready' ? ports.keep.read() : null;
      if (!sent) return;
      if (ports.now() < sent.since + ANSWER_LIMIT_MS) await follow(sent);
      else ports.keep.clear();
    },
  };
}

// The loop of the integration worker, moved from worker.ts: per connection, claim the next runnable
// command under a lease, renew it while the command runs, record a failure, release it; poll on a timer.
import { inCommandContext, integrationTimingsDir, timedIntegrationCommand } from '../observability/integration.js';
import { budgetedReader } from './freshness.js';
import type { CommandRow } from './store.js';
import type { ConnectionRuntime, Worker } from './worker.js';
import { type WorkerClock, CommandFailure, Deferred, Halted } from './worker-steps.js';

/** The narrow steps the loop runs: one per command kind, and the record of a failure. */
export interface WorkerSteps {
  runUpdate(rt: ConnectionRuntime, cmd: CommandRow): Promise<void>;
  runConfirm(rt: ConnectionRuntime, cmd: CommandRow): Promise<void>;
  runPublish(rt: ConnectionRuntime, cmd: CommandRow): Promise<void>;
  fail(rt: ConnectionRuntime, cmd: CommandRow, error: unknown): void;
}

/** The loop's mutable state: stopped (no polling), halted (nothing more is recorded), work in flight, timers. */
export interface LoopState {
  stopped: boolean;
  halted: boolean;
  running: Map<string, Promise<void>>;
  timers: Set<ReturnType<typeof setTimeout>>;
  heartbeats: Set<ReturnType<typeof setInterval>>;
}

/** What the loop reads from the worker. */
export interface LoopCore extends WorkerClock {
  runtimes: ReadonlyMap<string, ConnectionRuntime>;
  owner: string;
  leaseMs: number;
  pollMs: number;
  log: (line: string) => void;
  timingsDir: string | null | undefined;
  state: LoopState;
  steps: WorkerSteps;
}

export function workerLoop(core: LoopCore): Worker {
  const { runOne } = commandRunSteps(core);
  const { kick, schedule, hasRunnable } = loopSteps({ ...core, runOne });
  return workerHandle({ ...core, kick, schedule, hasRunnable });
}

// One command under its lease.
function commandRunSteps(core: LoopCore) {
  const { owner, leaseMs, at, ms, log, timingsDir, state } = core;
  const { heartbeats } = state;
  const { runUpdate, runConfirm, runPublish, fail } = core.steps;

  // One command, its failure handling included, in its context (src/observability/integration.ts).
  function runOne(rt: ConnectionRuntime, cmd: CommandRow): Promise<void> {
    return inCommandContext(
      { commandId: cmd.commandId, connection: rt.config.id, kind: cmd.kind, privateValues: rt.engine.privateValues },
      () => runInContext(rt, cmd),
    );
  }

  async function runInContext(rt: ConnectionRuntime, cmd: CommandRow): Promise<void> {
    const beat = setInterval(
      () => {
        if (!state.halted) rt.store.renew(cmd.commandId, owner, leaseMs, ms());
      },
      Math.max(50, Math.floor(leaseMs / 3)),
    );
    beat.unref?.();
    heartbeats.add(beat);
    // Bounded freshness per command (each request is bounded by freshness.timeoutMs too).
    rt = { ...rt, freshness: budgetedReader(rt.freshness, rt.config.freshnessBudgetMs) };
    try {
      const age = ms() - Date.parse(cmd.createdAt);
      if (age > rt.config.commandDeadlineSeconds * 1000 && !cmd.intentId) {
        throw new CommandFailure(
          'COMMAND_DEADLINE_EXCEEDED',
          `The command did not finish within ${rt.config.commandDeadlineSeconds} s of its submission; nothing was published by it. Submit it again.`,
        );
      }
      const dispatch = async (): Promise<void> => {
        if (cmd.kind === 'update-preview') await runUpdate(rt, cmd);
        else if (cmd.kind === 'confirm-review') await runConfirm(rt, cmd);
        else await runPublish(rt, cmd);
      };
      const dir = integrationTimingsDir(timingsDir);
      await timedIntegrationCommand(
        {
          dir,
          kind: cmd.kind,
          commandId: cmd.commandId,
          connection: rt.config.id,
          queuedMs: age,
          now: ms(),
          warn: log,
        },
        dispatch,
      );
    } catch (error) {
      if (error instanceof Deferred) {
        if (!state.halted) rt.store.update(cmd.commandId, { notBefore: ms() + 500 }, at(), error.message);
        return;
      }
      try {
        fail(rt, rt.store.getCommand(cmd.commandId) ?? cmd, error);
      } catch (inner) {
        if (!(inner instanceof Halted))
          log(
            `[integration] command ${cmd.commandId}: could not record the failure: ${inner instanceof Error ? inner.message : String(inner)}`,
          );
      }
    } finally {
      clearInterval(beat);
      heartbeats.delete(beat);
      if (!state.halted) rt.store.release(cmd.commandId, owner);
    }
  }

  return { runOne };
}

// The per-connection loops and the poll timer.
function loopSteps(core: LoopCore & { runOne: (rt: ConnectionRuntime, cmd: CommandRow) => Promise<void> }) {
  const { runtimes, owner, leaseMs, pollMs, ms, log, state, runOne } = core;
  const { running, timers } = state;

  async function loop(id: string): Promise<void> {
    const rt = runtimes.get(id);
    if (!rt) return;
    for (;;) {
      if (state.halted) return;
      const cmd = rt.store.claim(id, owner, leaseMs, ms());
      if (!cmd) return;
      await runOne(rt, cmd);
    }
  }

  function kick(id: string): void {
    if (state.halted || running.has(id)) return;
    const run = loop(id)
      .catch((error) =>
        log(`[integration] worker loop of ${id} failed: ${error instanceof Error ? error.message : String(error)}`),
      )
      .finally(() => running.delete(id));
    running.set(id, run);
  }

  function schedule(): void {
    if (state.stopped || state.halted) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      for (const id of runtimes.keys()) kick(id);
      schedule();
    }, pollMs);
    timer.unref?.();
    timers.add(timer);
  }

  function hasRunnable(rt: ConnectionRuntime): boolean {
    return rt.store.hasRunnable(rt.config.id, ms());
  }

  return { kick, schedule, hasRunnable };
}

type LoopSteps = ReturnType<typeof loopSteps>;

// The worker as its owner sees it: start, kick, drain, stop, idle, halt.
function workerHandle(core: LoopCore & LoopSteps): Worker {
  const { runtimes, owner, state, kick, schedule, hasRunnable } = core;
  const { running, timers, heartbeats } = state;

  return {
    owner,
    start() {
      if (!state.stopped) return;
      state.stopped = false;
      for (const id of runtimes.keys()) kick(id);
      schedule();
    },
    kick,
    async drain() {
      for (;;) {
        for (const id of runtimes.keys()) kick(id);
        const pending = [...running.values()];
        if (pending.length === 0) return;
        await Promise.all(pending);
        if (state.halted) return;
        // Stop once no connection has a runnable command now.
        const runnable = [...runtimes.values()].some((rt) => hasRunnable(rt));
        if (!runnable) return;
      }
    },
    async idle() {
      if (state.halted) return; // a halted worker's in-flight work is abandoned, as in a killed process
      await Promise.all([...running.values()]);
    },
    stop() {
      state.stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
    halt() {
      state.halted = true;
      state.stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const h of heartbeats) clearInterval(h);
      heartbeats.clear();
    },
  };
}

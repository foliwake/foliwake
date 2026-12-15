// Shared steps of the integration worker, moved from worker.ts: the contract refusal, the command row
// writes, the deadline and connection gates, the freshness proofs of the requested pages, the command → intent
// association and the settled publisher operation of a resumed command.
import type { PublishProgress } from '../publish/index.js';
import { messageForOthers } from '../sources/source-error.js';
import type { SiteEngine } from './engine.js';
import { FreshnessError, RelatedNotVerifiable } from './freshness.js';
import type { CommandRow, CommandState, FreshnessProof, IntegrationStore, ListProof } from './store.js';
import type { ConnectionRuntime } from './worker.js';

/** A refusal with a contract error code (never a secret in the message). */
export class CommandFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly state: CommandState = 'failed',
  ) {
    super(message);
    this.name = 'CommandFailure';
  }
}

export const COMMITTED = new Set(['committed', 'invalidation_pending', 'done']);
export const PRE_CAS = new Set(['requested', 'prepared', 'rebasing']);
export const UNKNOWN = new Set(['commit_pending', 'commit_unknown']);
export const RETRY_MS = 5000;

/** The worker's clock (WorkerOptions.now). */
export interface WorkerClock {
  at: () => Date;
  ms: () => number;
}

/** What the command row writes read from the worker: its clock, its log and whether it was halted. */
export interface CommandCore extends WorkerClock {
  isHalted: () => boolean;
  log: (line: string) => void;
}

// Writes of the command row: a state change, a recorded failure, a deferred reconciliation.
export function commandSteps(core: CommandCore) {
  const { at, ms, isHalted, log } = core;

  function set(
    rt: ConnectionRuntime,
    cmd: CommandRow,
    state: CommandState,
    stage: string | null,
    extra: Partial<Parameters<IntegrationStore['update']>[1]> = {},
    message: string | null = null,
  ): CommandRow {
    if (isHalted()) throw new Halted();
    return rt.store.update(cmd.commandId, { state, stage, ...extra }, at(), message);
  }

  function fail(rt: ConnectionRuntime, cmd: CommandRow, error: unknown): void {
    if (error instanceof Halted) return;
    if (error instanceof CommandFailure) {
      set(rt, cmd, error.state, error.state, { errorCode: error.code, errorMessage: error.message });
      return;
    }
    if (error instanceof FreshnessError || error instanceof RelatedNotVerifiable) {
      set(rt, cmd, 'failed', 'failed', { errorCode: error.code, errorMessage: error.message });
      return;
    }
    const code =
      typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code: string }).code) : 'INTERNAL';
    const detail = error instanceof Error ? error.message : String(error);
    log(`[integration] command ${cmd.commandId} failed: ${code}: ${detail}`);
    const message = error instanceof Error ? messageForOthers(error) : detail;
    set(rt, cmd, 'failed', 'failed', { errorCode: code, errorMessage: message });
  }

  function deferReconcile(rt: ConnectionRuntime, cmd: CommandRow, message: string): void {
    set(rt, cmd, 'reconciling', 'reconciling', { notBefore: ms() + RETRY_MS }, message);
  }

  return { set, fail, deferReconcile };
}

export type CommandSteps = ReturnType<typeof commandSteps>;

/** What the shared operation steps read from the worker. */
export type OperationCore = WorkerClock & Pick<CommandSteps, 'set' | 'deferReconcile'>;

// The deadline, the intent association and the settled operation, shared by update-preview and publish-reviewed.
export function operationSteps(core: OperationCore) {
  const { at, ms, set, deferReconcile } = core;

  // The overall command deadline, checked before every external step (sync, preview, publish).
  function checkDeadline(rt: ConnectionRuntime, cmd: CommandRow): void {
    if (ms() - Date.parse(cmd.createdAt) > rt.config.commandDeadlineSeconds * 1000) {
      throw new CommandFailure(
        'COMMAND_DEADLINE_EXCEEDED',
        `The command did not finish within ${rt.config.commandDeadlineSeconds} s of its submission; nothing was published by it. Submit it again.`,
      );
    }
  }

  // Association from the publisher's first progress event (its errors are swallowed by the
  // publisher, so the precommit check writes it again and fails the commit if it cannot).
  function associating(rt: ConnectionRuntime, cmd: CommandRow): (event: PublishProgress) => void {
    return (event) => {
      if (event.stage === 'validating') rt.store.associateIntent(cmd.commandId, event.operationId, at());
    };
  }

  // The associated operation after recovery when its CAS outcome was unknown; null: still unknown (deferred).
  async function settledOperation(
    rt: ConnectionRuntime,
    cmd: CommandRow,
  ): Promise<Awaited<ReturnType<SiteEngine['operation']>>> {
    const intentId = cmd.intentId as string;
    let op = await rt.engine.operation(intentId);
    if (!op)
      throw new CommandFailure(
        'INTERNAL',
        `The associated publisher operation ${intentId} is not recorded in this state database.`,
      );
    if (UNKNOWN.has(op.state) || PRE_CAS.has(op.state)) {
      cmd = set(rt, cmd, 'reconciling', `recover ${intentId}`);
      await rt.engine.recover();
      op = await rt.engine.operation(intentId);
      if (!op) throw new CommandFailure('INTERNAL', `The associated publisher operation ${intentId} disappeared.`);
      if (UNKNOWN.has(op.state)) {
        deferReconcile(rt, cmd, `The commit outcome of ${intentId} is still unknown; retrying recovery.`);
        return null;
      }
    }
    return op;
  }

  return { checkDeadline, associating, settledOperation };
}

export type OperationSteps = ReturnType<typeof operationSteps>;

export function gateActive(rt: ConnectionRuntime): void {
  if (!rt.isActive())
    throw new CommandFailure(
      'CONNECTION_INACTIVE',
      `Connection "${rt.config.id}" is suspended in the Foliwake integration configuration. Nothing was changed.`,
    );
}

export async function proofs(
  rt: ConnectionRuntime,
  cmd: CommandRow,
): Promise<Array<{ uuid: string; lang: string; proof: FreshnessProof }>> {
  const out = [];
  for (const page of cmd.pages) out.push({ uuid: page.uuid, lang: page.lang, proof: await rt.freshness(page) });
  return out;
}

// §10: list proofs of the requested pages' languages (null: the endpoint gave none; the list is then not verifiable).
export async function listProofs(rt: ConnectionRuntime, cmd: CommandRow): Promise<Record<string, ListProof | null>> {
  const out: Record<string, ListProof | null> = {};
  for (const lang of new Set(cmd.pages.map((p) => p.lang))) {
    try {
      out[lang] = await rt.freshness.list(lang);
    } catch (error) {
      if (!(error instanceof FreshnessError)) throw error;
      out[lang] = null;
    }
  }
  return out;
}

// Thrown by the precommit check when every selected page is already live with the target bytes:
// the publisher rejects the CAS (nothing changes) and the command ends `already-published`.
export class AlreadyPublished extends Error {
  constructor(
    readonly release: string | null,
    readonly generation: number | null,
  ) {
    super('Already published: this exact version is live; nothing changed.');
  }
}

// The command cannot run yet (it waits for an earlier command); retried shortly, not a failure.
export class Deferred extends Error {}

// Thrown inside a halted worker: the "process" is gone, nothing more is recorded.
export class Halted extends Error {
  constructor() {
    super('worker halted');
  }
}

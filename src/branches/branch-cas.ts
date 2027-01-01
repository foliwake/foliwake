// The CAS state machine of branch operations, moved from index.ts (releases contract §3.4.1, §6.6): an intent
// with the exact selection record and ref body → selection record create-only → commit_pending → CAS of
// branches/<label>/ref.json → done. A lost CAS never rebases; an unknown outcome is resolved from committed history
// before an identical resend; recovery never sends a CAS that was not sent. One module, write order unchanged.
import type { DatabaseSync } from 'node:sqlite';

import { toldFailure } from '../publish/told-failure.js';
import { StoreError } from '../store/errors.js';
import { putRecordAt } from '@foliwake/versioned-repository/foliwake-records';
import type { Store } from '../store/types.js';
import type { BranchDatabase, BranchIntent, BranchOperationState } from './db.js';
import { supersededMessage } from './deletion.js';
import type { BranchHooks } from './requests.js';
import {
  type FoundBranchRef,
  branchRefKey,
  committedHistory,
  readBranchRef,
  readSelection,
  selectionKey,
} from '@foliwake/release-formats/branches';
import type { BranchOutcome, BranchResult } from './index.js';
import { current, outcome } from './branch-intent.js';

export const JSON_TYPE = 'application/json';
const MAX_RESOLVE_ATTEMPTS = 4;
const OPEN_STATES: BranchOperationState[] = ['requested', 'commit_pending', 'commit_unknown'];

class HookCrash extends Error {}

// ------------------------------------------------------------ state machine

/** What the CAS state machine reads from the branch manager. */
export interface CasCore {
  store: Store;
  db: BranchDatabase;
  ts: () => string;
  hooks: BranchHooks;
  linkIntent: ((db: DatabaseSync, intentId: string) => void) | null;
}

export function branchCasSteps(core: CasCore) {
  const hook = hookStep(core);
  const { sendCas, committedIn } = casPrimitives(core);
  const settleLost = settleLostStep({ ...core, committedIn });
  const resolveUnknown = resolveUnknownStep({ ...core, sendCas, committedIn, settleLost });
  const { drive } = driveSteps({ ...core, hook, sendCas, settleLost, resolveUnknown });
  const recover = recoverStep({ ...core, resolveUnknown });
  return { drive, recover };
}

function hookStep(core: Pick<CasCore, 'hooks'>) {
  const { hooks } = core;

  async function hook(name: keyof BranchHooks, intent: BranchIntent): Promise<void> {
    const fn = hooks[name];
    if (typeof fn !== 'function') return;
    try {
      await fn.call(hooks, structuredClone(intent));
    } catch (error) {
      throw new HookCrash(name, { cause: error });
    }
  }

  return hook;
}

// The CAS itself and the committed-chain check.
function casPrimitives(core: Pick<CasCore, 'store'>) {
  const { store } = core;

  // One CAS attempt: 'applied' | 'lost'. Throws StoreError when the outcome is unknown.
  async function sendCas(intent: BranchIntent): Promise<'applied' | 'lost'> {
    const key = branchRefKey(intent.label);
    const bytes = Buffer.from(intent.ref_body, 'utf8');
    if (intent.base.ref_token === null) {
      const res = await store.putCreateOnly(key, bytes, JSON_TYPE);
      return res.status === 'created' ? 'applied' : 'lost';
    }
    const res = await store.putIfMatch(key, bytes, intent.base.ref_token, JSON_TYPE);
    return res.status === 'ok' ? 'applied' : 'lost';
  }

  // Is the intent's selection on the committed chain of `found`? (walks back to base)
  async function committedIn(intent: BranchIntent, found: FoundBranchRef | null): Promise<boolean> {
    if (!found) return false;
    if (found.ref.operation === intent.operation_id && found.ref.selection === intent.target.selection) return true;
    if (found.ref.generation < intent.target.generation) return false;
    const chain = await committedHistory(store, intent.label, { ref: found.ref, stopAt: intent.base.selection });
    return chain.some((item) => item.selection === intent.target.selection);
  }

  return { sendCas, committedIn };
}

type CasPrimitives = ReturnType<typeof casPrimitives>;
type Settle = (intent: BranchIntent) => Promise<BranchOutcome>;
type Check = () => Promise<string | null>;
type ResolveUnknown = (intent: BranchIntent, check: Check | null) => Promise<BranchOutcome>;

function refused(core: Pick<CasCore, 'db' | 'ts'>, intent: BranchIntent, message: string) {
  const state = intent.state === 'commit_unknown' ? 'commit_unknown' : 'failed';
  core.db.transition(intent, state, core.ts(), { code: 'BRANCH_SETTINGS_UNSUPPORTED', message });
  return outcome(intent);
}

function driveSteps(
  core: CasCore &
    Pick<CasPrimitives, 'sendCas'> & {
      hook: ReturnType<typeof hookStep>;
      settleLost: Settle;
      resolveUnknown: ResolveUnknown;
    },
) {
  const { store, db, ts, linkIntent, hook, sendCas, settleLost, resolveUnknown } = core;

  async function drive(intent: BranchIntent, check: Check): Promise<BranchOutcome> {
    db.insert(intent, ts(), linkIntent);
    try {
      await hook('afterIntent', intent);
      await putRecordAt(store, selectionKey(intent.label, intent.target.selection), intent.selection_record);
      const reason = await check();
      if (reason) return refused(core, intent, reason);
      db.transition(intent, 'commit_pending', ts());
      await hook('beforeCas', intent);
    } catch (error) {
      if (error instanceof HookCrash) throw error.cause;
      if (error instanceof StoreError) {
        db.transition(intent, 'failed', ts(), {
          code: 'BRANCH_STORE_FAILED',
          message: `Store failure before the CAS: ${toldFailure(error)}`,
        });
        return outcome(intent);
      }
      throw error;
    }
    return casAndSettle(intent, check);
  }

  async function casAndSettle(intent: BranchIntent, check: Check): Promise<BranchOutcome> {
    let status: 'applied' | 'lost';
    try {
      status = await sendCas(intent);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      db.transition(intent, 'commit_unknown', ts(), { message: toldFailure(error) });
      return resolveUnknown(intent, check);
    }
    if (status === 'applied') {
      try {
        await hook('afterCas', intent); // a crash here leaves commit_pending for recover()
      } catch (error) {
        throw error instanceof HookCrash ? error.cause : error;
      }
      db.transition(intent, 'done', ts());
      return outcome(intent);
    }
    return settleLost(intent);
  }

  return { drive, casAndSettle };
}

function settleLostStep(core: Pick<CasCore, 'store' | 'db' | 'ts'> & Pick<CasPrimitives, 'committedIn'>) {
  const { store, db, ts, committedIn } = core;

  // The CAS certainly did not apply now; decide from what is committed instead.
  async function settleLost(intent: BranchIntent): Promise<BranchOutcome> {
    const found = await readBranchRef(store, intent.label);
    if (found && found.ref.branch !== intent.branch) {
      db.transition(intent, 'failed', ts(), {
        code: 'BRANCH_LABEL_COLLISION',
        message: `Label ${intent.label} already belongs to branch ${JSON.stringify(found.ref.branch)}.`,
      });
      return outcome(intent);
    }
    if (await committedIn(intent, found)) {
      db.transition(intent, 'done', ts(), { message: 'committed; later superseded by another selection' });
      return outcome(intent);
    }
    // Deployment ordering: an update or delete with a sequence at least as
    // new committed first; this older request never overwrites it.
    if (
      intent.sequence !== undefined &&
      typeof found?.ref.sequence === 'number' &&
      found.ref.sequence >= intent.sequence
    ) {
      db.transition(intent, 'failed', ts(), {
        code: 'BRANCH_SUPERSEDED',
        message: supersededMessage(intent.branch, intent.sequence, found.ref.sequence),
      });
      return outcome(intent);
    }
    if (found?.ref.retired) {
      db.transition(intent, 'failed', ts(), {
        code: 'BRANCH_CONFLICT',
        message: `Branch ${intent.branch} was deleted while this selection was pending; nothing was overwritten. Re-run the update to revive it.`,
      });
      return outcome(intent);
    }
    if (!found) {
      // The reference cannot disappear; treat as an unknown store state.
      db.transition(intent, 'commit_unknown', ts(), {
        message: `${branchRefKey(intent.label)} is missing after a lost CAS`,
      });
      return outcome(intent);
    }
    const head = await readSelection(store, intent.label, found.ref.selection);
    if (intent.kind === 'branch_bootstrap') {
      db.transition(intent, 'noop', ts(), {
        message: `Branch ${intent.branch} already exists; bootstrap runs only once.`,
      });
      return outcome(intent, current(found.ref, head));
    }
    // An ordered request is a noop only through select()'s own check (it must
    // record its sequence); here it is a conflict, which a re-run resolves.
    if (
      intent.sequence === undefined &&
      head.code_release === intent.target.code_release &&
      head.source_revision === intent.target.source_revision
    ) {
      db.transition(intent, 'noop', ts(), {
        message: `Another operation already selected ${intent.target.code_release} for ${intent.branch}.`,
      });
      return outcome(intent, current(found.ref, head));
    }
    db.transition(intent, 'failed', ts(), {
      code: 'BRANCH_CONFLICT',
      message: `Branch ${intent.branch} changed to ${head.code_release} (generation ${found.ref.generation}) while this selection was pending; nothing was overwritten. Re-run the update if ${intent.target.code_release} should still win.`,
    });
    return outcome(intent, current(found.ref, head));
  }

  return settleLost;
}

function resolveUnknownStep(core: Pick<CasCore, 'store' | 'db' | 'ts'> & CasPrimitives & { settleLost: Settle }) {
  const { store, db, ts, sendCas, committedIn, settleLost } = core;

  // Recovery passes no check and never resends. An immediate retry must prove the selection
  // is still at its base and check delivery again before sending the identical write.
  async function resolveUnknown(intent: BranchIntent, check: Check | null): Promise<BranchOutcome> {
    for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt++) {
      let found: FoundBranchRef | null;
      try {
        found = await readBranchRef(store, intent.label);
        if (found && found.ref.branch === intent.branch && (await committedIn(intent, found))) {
          db.transition(
            intent,
            'done',
            ts(),
            found.ref.selection === intent.target.selection
              ? {}
              : { message: 'committed; later superseded by another selection' },
          );
          return outcome(intent);
        }
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        continue;
      }
      const unchanged = intent.base.ref_token === null ? !found : found?.token === intent.base.ref_token;
      if (!unchanged) return settleLost(intent);
      if (!check) {
        db.transition(intent, 'failed', ts(), {
          code: 'BRANCH_INTERRUPTED',
          message:
            'Interrupted before its commit (the branch is still at its base); recovery sends nothing. Run the request again.',
        });
        return outcome(intent);
      }
      try {
        const reason = await check();
        if (reason) return refused(core, intent, reason);
        const status = await sendCas(intent); // identical body, identical precondition
        if (status === 'applied') {
          db.transition(intent, 'done', ts());
          return outcome(intent);
        }
        return settleLost(intent);
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
      }
    }
    if (intent.state !== 'commit_unknown') db.transition(intent, 'commit_unknown', ts());
    return outcome(intent, {
      message: 'The CAS outcome could not be established; run recover once the store is reachable.',
    });
  }

  return resolveUnknown;
}

function recoverStep(core: Pick<CasCore, 'db' | 'ts'> & { resolveUnknown: ResolveUnknown }) {
  const { db, ts, resolveUnknown } = core;

  // Finishes every open operation from SQLite plus the store's committed history.
  async function recover(): Promise<BranchResult[]> {
    const results: BranchResult[] = [];
    for (const intent of db.inStates(OPEN_STATES)) {
      try {
        if (intent.state === 'requested') {
          // No CAS was sent, and recovery never sends one: it is not started again, only closed.
          db.transition(intent, 'failed', ts(), {
            code: 'BRANCH_INTERRUPTED',
            message: 'Interrupted before its commit; nothing changed. Run the request again.',
          });
          results.push(outcome(intent));
        } else {
          results.push(await resolveUnknown(intent, null));
        }
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        results.push(outcome(intent, { message: `Store failure during recovery: ${toldFailure(error)}` }));
      }
    }
    return results;
  }

  return recover;
}

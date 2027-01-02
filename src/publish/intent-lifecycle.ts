// The life of an intent, moved from index.ts: a new intent and its base, its result, its terminal state,
// progress events and test hooks, and the guard that turns a failure into a terminal state where safe.
import type { Diagnostic } from '../content/diagnostics.js';
import type { NewIntent, OperationKind, OperationState, PublishIntent, PublisherDatabase } from './db.js';
import { HookCrash, PublishError } from './errors.js';
import { toldFailure } from './told-failure.js';
import type { LiveState } from './live-state.js';
import type { ProgressStage, PublishProgress } from './progress-events.js';
import type { PublisherCore } from './publisher-core.js';
import type { IntentHookName, PublishResult, PublisherHooks, SnapshotObservation } from './publisher-types.js';
import { type Channel, newOperationId } from './records.js';
import { StoreError } from '../store/errors.js';
import { withOperationScope } from './operation-scope.js';

export const COMMITTED_STATES: ReadonlySet<OperationState> = new Set<OperationState>([
  'committed',
  'invalidation_pending',
  'done',
]);
/** Acceptance describes what landed, independently of whether the table parsed successfully. */
export function acceptance(intent: PublishIntent, state = intent.state) {
  if (!intent.redirect_requested) return {};
  const success = COMMITTED_STATES.has(state) || state === 'noop';
  const pages = success && intent.pages.length > 0;
  const redirects = success && !!intent.redirect_selection && intent.redirect_report?.accepted === true;
  return { accepted: { pages, redirects } };
}

export const PRE_CAS_STATES: ReadonlySet<OperationState> = new Set<OperationState>([
  'requested',
  'prepared',
  'rebasing',
]);

export const MAX_REBASES = 3;

// A release other operations do not rebase across: it replaced the site as a whole.
export const replacedTheSite = (kind: string): boolean => kind.startsWith('rollback_') || kind === 'site_migration';

/**
 * The warnings an operation tells in a state. Those of a preview ask for a review of its pages, so only a preview
 * that landed tells them; they stay with the operation, so one that recovery finds landed tells them then.
 */
export function toldWarnings(
  { channel, block_warnings: warnings = [] }: Pick<PublishIntent, 'channel' | 'block_warnings'>,
  state: OperationState,
): NonNullable<PublishIntent['block_warnings']> {
  return channel === 'preview' && !COMMITTED_STATES.has(state) ? [] : warnings;
}

/** Why a release goes without the sitemap it asks for: said, since nobody chose it. */
function sitemapNote({ sitemap_report: report }: PublishIntent): string | null {
  if (!report?.why) return null;
  if (report.none !== 'off') return `No sitemap: ${report.why}.`;
  return `This release has no sitemap. ${report.why} The next publication tries again.`;
}

function resultSteps(core: PublisherCore) {
  const { db, ts } = core;

  function result(
    intent: PublishIntent,
    extra: {
      state?: OperationState;
      message?: string | undefined;
      code?: string | null | undefined;
      diagnostics?: Diagnostic[] | undefined;
    } = {},
  ): PublishResult {
    const out: PublishResult = {
      ...acceptance(intent, extra.state),
      operationId: intent.operation_id,
      kind: intent.kind,
      state: extra.state ?? intent.state,
    };
    if (COMMITTED_STATES.has(out.state) && intent.target) {
      out.generation = intent.target.generation;
      out.siteRelease = intent.target.site_release;
    }
    if (intent.code_release) out.codeRelease = intent.code_release;
    if (intent.source_revision) out.sourceRevision = intent.source_revision;
    const warnings = toldWarnings(intent, out.state);
    if (warnings.length > 0) out.blockWarnings = warnings;
    if (intent.source_repository) out.sourceRepository = intent.source_repository;
    const message = extra.message ?? intent.message;
    const landed = COMMITTED_STATES.has(out.state);
    const notes = [message, ...(landed ? [sitemapNote(intent), ...(intent.lookup_notes ?? [])] : [])].filter(Boolean);
    if (notes.length > 0) out.message = notes.join(' ');
    if (extra.code) out.code = extra.code;
    if (extra.diagnostics) out.diagnostics = extra.diagnostics;
    if (intent.redirect_report) out.redirects = intent.redirect_report;
    if (intent.inputs) out.inputs = intent.inputs;
    if (intent.sitemap_report && landed) out.sitemap = intent.sitemap_report;
    if (intent.language_report && landed) out.leftOutLanguages = intent.language_report;
    if (intent.channel === 'live' && intent.invalidation?.state === 'not_required') out.invalidation = 'not_required';
    if (
      (intent.kind === 'code_release' || intent.kind === 'rollback_code' || intent.kind === 'site_migration') &&
      !intent.init &&
      intent.base
    ) {
      out.previousSiteRelease = intent.base.site_release;
      out.previousCodeRelease = intent.base.code_release ?? null;
    }
    if (intent.deploy_sequence !== undefined) out.deploySequence = intent.deploy_sequence;
    return out;
  }

  function terminal(
    intent: PublishIntent,
    state: OperationState,
    code: string | null,
    message: string | undefined,
    diagnostics?: Diagnostic[],
  ): PublishResult {
    intent.error_code = code ?? null;
    db.saveIntent(intent, ts(), state, message ?? state);
    return result(intent, { code, message, diagnostics });
  }

  return { result, terminal };
}

// The guard of an operation body, over the results above.
function guardStep(core: PublisherCore, { result, terminal }: ReturnType<typeof resultSteps>) {
  const { db, ts } = core;

  // Runs one operation body; turns failures into terminal states where safe. What the body deferred to the end of
  // its operation (operation-scope.ts) is disposed once it has ended.
  function guarded(intent: PublishIntent, body: () => Promise<PublishResult>): Promise<PublishResult> {
    return withOperationScope(intent.operation_id, () => guardedBody(intent, body));
  }

  async function guardedBody(intent: PublishIntent, body: () => Promise<PublishResult>): Promise<PublishResult> {
    try {
      return await body();
    } catch (error) {
      if (error instanceof HookCrash) throw error.cause;
      const state = db.operationState(intent.operation_id) ?? intent.state;
      intent.state = state;
      if (PRE_CAS_STATES.has(state)) {
        if (error instanceof PublishError)
          return terminal(intent, 'failed', error.code, error.message, error.diagnostics ?? undefined);
        if (error instanceof StoreError) {
          const message = `Store failure before the CAS: ${toldFailure(error)}`;
          return terminal(intent, 'failed', 'PUBLISH_STORE_FAILED', message);
        }
        terminal(intent, 'failed', 'PUBLISH_INTERNAL', toldFailure(error));
        throw error;
      }
      if (state === 'commit_pending' || state === 'commit_unknown') {
        if (state === 'commit_pending') db.saveIntent(intent, ts(), 'commit_unknown', toldFailure(error));
        return result(intent, {
          state: 'commit_unknown',
          code: 'PUBLISH_COMMIT_UNKNOWN',
          message: `CAS outcome unknown (${toldFailure(error)}); run recover()`,
        });
      }
      throw error;
    }
  }

  return { guarded };
}

/** An intent's result, its terminal state, and the guard of an operation body. */
export function intentResults(core: PublisherCore) {
  const results = resultSteps(core);
  return { ...results, ...guardStep(core, results) };
}

export interface IntentEventOptions {
  hooks: PublisherHooks;
  onProgress: ((event: PublishProgress) => void) | undefined;
}

export function intentEvents({ hooks, onProgress }: IntentEventOptions) {
  // Progress for the CLI: {operationId, kind, stage}. Never throws into the operation.
  function progress(
    intent: PublishIntent,
    stage: ProgressStage,
    times: { committedAt?: number; finalDueAt?: number; built?: { done: number; total: number } } = {},
  ): void {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({
        operationId: intent.operation_id,
        kind: intent.kind,
        stage,
        pages: [...(intent.pages ?? [])],
        ...times,
      });
    } catch {
      // ignored by design
    }
  }

  async function hook(name: IntentHookName, intent: PublishIntent): Promise<void> {
    const fn = hooks[name];
    if (typeof fn !== 'function') return;
    try {
      await fn.call(hooks, structuredClone(intent));
    } catch (error) {
      throw new HookCrash(name, error);
    }
  }

  // The afterSnapshot hook (its payload is an observation, not the intent); same crash semantics.
  async function observeSnapshot(observation: SnapshotObservation): Promise<void> {
    const fn = hooks.afterSnapshot;
    if (typeof fn !== 'function') return;
    try {
      await fn.call(hooks, structuredClone(observation));
    } catch (error) {
      throw new HookCrash('afterSnapshot', error);
    }
  }

  return { progress, hook, observeSnapshot };
}

export function intentCreation(core: PublisherCore, liveOrigin: string | null) {
  const { site, ts } = core;
  // Annotated: db.insertIntent is an assertion function (TS2775).
  const db: PublisherDatabase = core.db;

  function newIntent(
    kind: OperationKind,
    {
      requestedBy,
      pages = [],
      rollbackTo = null,
      init = false,
      channel = 'live',
    }: {
      requestedBy?: string | null | undefined;
      pages?: string[];
      rollbackTo?: string | null;
      init?: boolean;
      channel?: Channel | null;
    },
  ): PublishIntent {
    const intent: NewIntent = {
      operation_id: newOperationId(),
      kind,
      site,
      channel,
      requested_by: requestedBy ?? null,
      pages,
      selected: [],
      base: null,
      target: null,
      rebase_count: 0,
      invalidation: null,
      rollback_to: rollbackTo,
      init,
      // Read once, here: a restart or a rebuild of this operation uses the same address.
      ...(liveOrigin === null ? {} : { live_origin: liveOrigin }),
    };
    db.insertIntent(intent, 'requested', ts());
    return intent;
  }

  function setBase(intent: PublishIntent, live: LiveState): void {
    intent.base = { generation: live.ref.generation, site_release: live.srId, ref_token: live.token };
  }

  return { newIntent, setBase };
}

// A preview or publication of a configured site, without transport: the
// dashboard, the Drupal integration and tools run it; the CLI shares its
// openers and refresh wait. Ordering and retry boundaries are safety-relevant
// (see runContentOperation).
import type {
  ObjectWarning,
  PrecommitCheck,
  Publisher,
  PublisherOptions,
  PublishProgress,
  PublishResult,
} from '../publish/index.js';
import type { ExpectedVersion } from '../publish/db.js';
import { createOperationRecords, optionalPropertyOf, refKey } from '../publish/records.js';
import { BRAND } from '@foliwake/release-formats/brand';
import type { PublishConfig } from '../shared/config.js';
import { phase, startPhase, timingLabel } from '../observability/timings.js';
import type { CredentialedSite } from '../sites/config.js';
import { refusePublishedPathClashes, refuseStalePages } from '../sources/snapshots.js';
import { retryBusy } from './busy.js';
import { toldError } from '../observability/hidden-errors.js';
import { openSiteContentRoot, openSitePublisher, publisherRoot } from './site-content.js';
import { type SourceInputs, pinWithInputs } from './source-inputs.js';
import { type PublishResync, openResynced } from './publish-resync.js';
import { refuseWhilePaused } from './storage-move/publishing-hold.js';

/** A preview or publication requested by the dashboard (no output; the caller reports). */
export interface ContentOperationRequest {
  kind: 'preview' | 'publish';
  /** Preview: null = every valid page. Publish: the selected pages (required). */
  pages: string[] | null;
  /** Publish: the reviewed version (required by the dashboard API). */
  expect?: ExpectedVersion | null;
  includeRedirects?: boolean;
  /** The lookups it renews (preview) or publishes as reviewed, with the pages or alone (`pages: []`). */
  collections?: string[];
  acceptRedirectOmissions?: boolean;
  expectLive?: string;
  redirectReview?: string;
  useSelected?: string[];
  requestedBy: string;
  onProgress?: (event: PublishProgress) => void;
  /** Wait (bounded) for this publication's own cache refresh after its commit (like --wait). */
  wait?: boolean;
  /** Bound of that wait (default: settle delay + 30 s). */
  refreshTimeoutMs?: number;
  /**
   * W3: called once with the publisher's result as soon as it committed (`committed`, or `done` when
   * nothing needs a refresh), before the bounded refresh wait. It must not throw (errors are logged).
   */
  onCommitted?: (result: PublishResult) => void;
  /** The publisher's precommit check (src/publish/index.ts PrecommitCheck), right before the CAS. */
  precommit?: PrecommitCheck | null;
  precommitTimeoutMs?: number;
  /** Preview: compile against this prepared code instead of live code (`--code`; a pushed commit). */
  compilationCode?: string | null;
  /** Runs in the transaction that inserts the publisher's intent (core links its operation). */
  linkIntent?: PublisherOptions['linkIntent'];
  /** Publish: pages the latest sync kept unread are synced by ID first, with these credentials (publish-resync.ts). */
  resync?: PublishResync;
}

/** The cache refresh of a committed publication after a bounded wait. */
export interface CacheRefresh {
  /** `not_required`: no cache is configured, so the commit had nothing to refresh. */
  state: 'done' | 'pending' | 'not_required';
  /** Why it is still pending (purge failure, busy state database, time limit), or why it is not required. */
  reason: string | null;
}

export interface ContentOperationOutcome {
  result: PublishResult;
  /** The source snapshots the content was pinned with. */
  inputs: SourceInputs;
  warnings: string[];
  /** Set when `wait` was requested and the publication committed. */
  refresh?: CacheRefresh | null;
}

/** Default bound of the wait for a committed operation's own cache refresh (`wait`, CLI --wait). */
export const refreshTimeoutMs = (config: { settleDelayMs: number }): number => config.settleDelayMs + 30000;

/**
 * Preview-preserve: the current preview site release, read BEFORE the content root is pinned
 * (null: no preview yet; undefined: unreadable — the publisher then drops nothing for absence).
 * Passed to publisher.preview as `pinnedBase` so a selected update can tell a page removed from
 * the pinned sources from a page a newer preview added after the pin.
 */
export async function readPreviewPin(config: { store: PublishConfig['store'] | CredentialedSite['store'] }): Promise<string | null | undefined> {
  try {
    const { openStore } = await import('../store/index.js');
    const got = await openStore(config.store).get(refKey('preview'));
    if (got.status !== 'ok') return null;
    const ref: unknown = JSON.parse(got.body.toString('utf8'));
    const id = optionalPropertyOf(ref, 'site_release');
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * after a commit the result is final. Waits (bounded)
 * for this operation's own cache refresh and reports its outcome separately;
 * never throws (a lease, busy-database or purge failure becomes `reason`).
 */
export async function settleCommitted(publisher: Pick<Publisher, 'settleInvalidation'>, result: PublishResult, timeoutMs: number, signal?: AbortSignal): Promise<{ result: PublishResult; refresh: CacheRefresh }> {
  try {
    const settled = await publisher.settleInvalidation(result.operationId, { timeoutMs, ...(signal ? { signal } : {}) });
    if (settled.pending === 0) return { result: { ...result, state: settled.state === 'done' ? 'done' : result.state }, refresh: { state: 'done', reason: null } };
    return { result, refresh: { state: 'pending', reason: settled.reason } };
  } catch (error) {
    return { result, refresh: { state: 'pending', reason: `the cache refresh could not run: ${toldError(error)}` } };
  }
}

/** The result of a live write, with its own cache refresh when it was committed (null: there is none to wait for). */
export async function completedWrite(
  publisher: Pick<Publisher, 'settleInvalidation'>,
  made: PublishResult,
  config: CredentialedSite,
): Promise<{ result: PublishResult; refresh: CacheRefresh | null }> {
  if (made.state !== 'committed') return { result: made, refresh: null };
  return settleCommitted(publisher, made, refreshTimeoutMs(config));
}

const OBJECT_WARNING_TEXT: Record<ObjectWarning['code'], string> = {
  RELEASE_OBJECT_MISSING: 'are gone from the store; live answers 503 for them until they are stored again',
  RELEASE_OBJECT_RECHECK_FAILED: 'could not be checked after the commit',
};

// The post-commit recheck's findings (publish-op.ts noteSkippedRecheck): the commit stands, said once per code.
export function objectWarningLines(result: PublishResult): string[] {
  return (result.objectWarnings ?? []).map(
    ({ code, keys }) => `${code}: files the published release lists (${keys.join(', ')}) ${OBJECT_WARNING_TEXT[code]}.`,
  );
}

/**
 * The same engine path as `foliwake preview` / `foliwake publish` of a
 * configured site: pinned content root with its selections, stale-source and
 * published-path refusals, then the publisher (which enforces `expect`).
 * Throws the engine's coded errors (SourceError incl. SOURCE_SELECTION_CHANGED, PublishError…).
 */
export async function runContentOperation(config: CredentialedSite, request: ContentOperationRequest): Promise<ContentOperationOutcome> {
  // Also for writers outside core (the editor integration): a storage move the owner paused publishing for.
  await refuseWhilePaused(config.dbPath, config.id);
  // Only the pin/open phase is retried on a busy state database (it
  // writes nothing to the store). The publisher call below is never re-run:
  // a throw after its commit must not turn a publication into a "noop".
  // Once the publisher returned a result, nothing below may turn it into a
  // throw (review 2 P2-A): the refresh wait never throws, and close/dispose
  // failures after a result are logged, not raised.
  const pinnedBase = request.kind === 'preview' && request.pages ? await phase('preview-pin.read', () => readPreviewPin(config)) : undefined; // before the pin
  // Opt-in timings (integration worker / dashboard; no-ops without a recorder): the steps before the publisher operation exists.
  const records = createOperationRecords(); // W2: this operation's immutable records, shared by its readers
  const open = () => phase('content.open', () => retryBusy(() => pinWithInputs(config, () => openSiteContentRoot(config, { persistIdentity: true, records }))));
  const { content, inputs } = request.kind === 'publish' && request.resync ? await openResynced(config, request.pages ?? [], request.resync, open) : await open();
  let outcome: ContentOperationOutcome | null = null;
  const afterResult = (what: string, error: unknown): void => {
    if (!outcome) throw error;
    console.error(`[${BRAND.command}] ${request.kind}: ${what} failed after the operation finished (its result stands):`, error);
  };
  try {
    const requested = request.kind === 'publish' ? (request.pages ?? []) : request.pages;
    const endGuards = startPhase('content.guards');
    const { warnings } = refuseStalePages({ stale: content.stale, requested, state: content.identity, useSelected: request.useSelected ?? [], channel: request.kind === 'publish' ? 'live' : 'preview', notReread: content.notReread });
    refusePublishedPathClashes(content, requested, request.kind === 'publish' ? 'live' : 'preview');
    endGuards();
    const linked = request.linkIntent ? { linkIntent: request.linkIntent } : {};
    const use = { onProgress: request.onProgress, intent: 'use' as const, records, ...linked };
    const opening = { config, ...publisherRoot(content), ...use };
    const { publisher } = await phase('publisher.open', () => retryBusy(() => openSitePublisher(opening)));
    try {
      const result = await publishContent(publisher, request, inputs, pinnedBase);
      timingLabel('operation', result.operationId);
      // The publisher's own warnings too, e.g. a publication rebased onto code whose site
      // block definitions differ from those the pages were compiled with.
      const blockLines = (result.blockWarnings ?? []).map((w) => w.message);
      const reported = [...warnings, ...blockLines, ...objectWarningLines(result)];
      outcome = { result, inputs, warnings: reported, refresh: null };
      // W3: report the committed result before the bounded refresh wait (the dashboard shows
      // "Published — cache refresh pending" with the release). A listener error never changes the result.
      if (request.onCommitted && (result.state === 'committed' || result.state === 'done')) {
        try {
          request.onCommitted(result);
        } catch (error) {
          afterResult('reporting the commit', error);
        }
      }
      if (result.state === 'committed' && request.wait) {
        const settled = await phase('cache.settle', () => settleCommitted(publisher, result, request.refreshTimeoutMs ?? refreshTimeoutMs(config)));
        outcome = { result: settled.result, inputs, warnings: reported, refresh: settled.refresh };
      }
      return outcome;
    } finally {
      try {
        publisher.close();
      } catch (error) {
        afterResult('closing the publisher', error);
      }
    }
  } finally {
    try {
      await content.dispose();
    } catch (error) {
      afterResult('removing the pinned content', error);
    }
  }
}

function publishContent(
  publisher: Publisher,
  request: ContentOperationRequest,
  inputs: SourceInputs,
  pinnedBase: string | null | undefined,
) {
  const timeout = request.precommitTimeoutMs;
  const limit = timeout !== undefined ? { precommitTimeoutMs: timeout } : {};
  const precommit = request.precommit ? { precommit: request.precommit, ...limit } : {};
  const common = {
    requestedBy: request.requestedBy,
    inputs,
    ...precommit,
    ...(request.includeRedirects ? { includeRedirects: true } : {}),
    ...(request.collections ? { collections: request.collections } : {}),
  };
  return phase(`publisher.${request.kind}`, () =>
    request.kind === 'publish'
      ? publisher.publish({
          ...common,
          pages: request.pages ?? [],
          ...(request.expect ? { expect: request.expect } : {}),
          ...(request.expectLive ? { expectLive: request.expectLive } : {}),
          ...(request.redirectReview ? { redirectReview: request.redirectReview } : {}),
          ...(request.acceptRedirectOmissions ? { acceptRedirectOmissions: true } : {}),
        })
      : publisher.preview({
          ...common,
          pages: request.pages ?? undefined,
          ...(pinnedBase !== undefined ? { pinnedBase } : {}),
          ...(request.compilationCode ? { compilationCode: request.compilationCode } : {}),
        }),
  );
}

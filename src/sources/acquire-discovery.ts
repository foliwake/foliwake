// Discovery phase of a source sync's acquisition (moved from coordinator.ts `acquire`): the scan
// handle and the upstream identity check, listItems until complete, ignored items dropped, page IDs
// bound (a pure decision over the accepted state, re-checked at selection), and which listed items
// this attempt reads (a full sync reads every one; a scoped or incremental one keeps the others).
import { hasLiveRoot } from '../collections/document-plan.js';
import type { LiveCompilation } from './engine-render.js';
import { count, phase } from '../observability/timings.js';
import type { PluginSource } from './config.js';
import { type BindOutcome, type BindRequest, bindAsIs, bindKey, bindPageIds } from './identity.js';
import type { ItemBatch, ItemDescriptor, ScanHandle, ScanScope } from './plugin-api.js';
import type { ReadReason, ScopedFallbackCode } from './scoped.js';
import { type SourceSite, readManifest } from './snapshots.js';
import { incrementalProblem, readReasons } from './scope-plan.js';
import type { CheckedSession } from './checked-session.js';
import { deferralBase } from './deferral.js';
import { type SyncReplacements, replaceGone, replacementNotice } from './page-replace.js';
import { compileRules } from './mappings.js';
import { type ListedItems, screenListed } from './listed-paths.js';
import { JobFailure } from './job-errors.js';
import { validateItemBatch, validateScanHandle } from './validate.js';
import { type JobContext, diag, operate } from './sync-job.js';
import type { ReadFacts, ScopeState } from './acquire-read.js';
import { sourceBlocksOf } from './source-blocks.js';
import { RelistNeeded, listedScopeOnly, scanScopeOf, unlistedItems } from './unlisted.js';
import type { AcquireContext, AcquireState } from './acquire.js';

/** What discovery decided: the read phase's facts and what the materialize phase needs besides. */
export interface Discovered extends ReadFacts {
  listedModifiedAt: Map<string, string>; // native ID → modified time, display only
  requests: BindRequest[];
  outcome: BindOutcome;
  replace: SyncReplacements;
  siteBlocks: LiveCompilation | undefined;
  /** Kept items whose unchanged content fingerprint confirms them (verified for publication). */
  confirmed: Set<string>;
  /** Kept items a scoped listing did not list (unlisted.ts): never read here, never confirmed. */
  unlisted: Set<string>;
}

type Registered = Extract<PluginSource, { ok: true }>['registered'];

// ---- discovery: complete or nothing (a scoped update discovers completely too)
export async function discover(
  site: SourceSite,
  job: JobContext,
  active: CheckedSession,
  registered: Registered,
  ctx: AcquireContext,
  state: AcquireState,
  complete = false,
): Promise<Discovered> {
  const { source } = job;
  const { diagnostics, pageIds } = state;
  const leaks = (text: string | null | undefined): boolean => job.secrets.leaks(text);
  const requested = ctx.report?.requested ?? null;
  const siteBlocks = state.compilation;
  const asked = scanRequest(siteBlocks, ctx, registered, complete);
  const scan = await phase('discovery.scan', () =>
    operate(job, 'scan', (op) => active.call('beginScan', [asked, op]), validateScanHandle),
  );
  state.handle = scan;
  if (leaks(scan.binding) || leaks(scan.revision) || leaks(scan.scanId))
    throw new JobFailure('SOURCE_INVALID_OUTPUT', 'the scan handle contains a credential value');
  refuseOtherBinding(source.id, ctx, scan);
  const { items, listedModifiedAt, seen } = await listAll(job, active, scan);
  refuseListedDocuments(job, scan, items);
  const partial = listedScopeOnly(asked, scan, ctx.plan);
  const unlisted = partial ? unlistedItems(ctx.plan!, requested ?? [], seen) : [];
  items.push(...unlisted);
  count('items.unlisted', unlisted.length);
  // Document paths reported at discovery: an ignored item is dropped unread; the others' namespaced-ID heads.
  const listed = screenListed(
    items.sort((a, b) => compare(a.nativeId, b.nativeId)),
    source.id,
    compileRules(source.mappings),
    leaks,
  );
  items.splice(0, items.length, ...listed.items);
  count('items.ignored', listed.ignored.size);
  if (items.length === 0 && ctx.previous) {
    const previousItems = (await readManifest(site, source.id, ctx.previous.snapshot)).items.length;
    if (previousItems > 0)
      diagnostics.push(
        diag(
          source,
          'list',
          'SOURCE_EMPTY_DISCOVERY',
          `the source answered with no items; the selected snapshot ${ctx.previous.snapshot} has ${previousItems}. Selecting the empty snapshot unpublishes nothing.`,
          { severity: 'warning' },
        ),
      );
  }
  const { requests, replace, outcome } = await bindIdentities(site, job, ctx, state, listed, items);
  const kept = new Set(unlisted.map((i) => i.nativeId));
  const gone = (id: string): boolean => (!seen.has(id) && !kept.has(id)) || listed.ignored.has(id);
  const scoped = await scopeOf(job, ctx, state, { scan, items, gone, siteBlocks, unlisted: kept, partial });
  const byNative = new Map(items.map((i) => [i.nativeId, i]));
  return {
    active,
    scan,
    registered,
    items,
    byNative,
    diagnostics,
    pageIds,
    ...scoped,
    maxSnapshotBytes: ctx.maxSnapshotBytes,
    evidence: ctx.evidence,
    listedModifiedAt,
    requests,
    outcome,
    replace,
  };
}

// Before any page is read: the default dialect decides which references are images, and whether the
// requested items may be listed alone (unlisted.ts).
function scanRequest(
  siteBlocks: LiveCompilation | undefined,
  ctx: AcquireContext,
  registered: Registered,
  complete: boolean,
): ScanScope {
  if (complete) return { kind: 'all' };
  const capable = registered.descriptor.capabilities.scopedListing;
  return scanScopeOf(ctx.plan, ctx.report?.requested ?? null, capable, siteBlocks?.authoringDefault ?? null);
}

/**
 * The documents of collections are listed apart from the pages, by a scan of the whole source. An item without a path is
 * no sign of one: two pages with one ID have none, and reading them says so. checkFinalSnapshot looks at every file.
 */
function refuseListedDocuments({ documents }: JobContext, scan: ScanHandle, items: readonly ItemDescriptor[]): void {
  if (!documents?.roots.size) return;
  const isOpen = items.some(({ path }) => path !== undefined && documents.rootOf(path) !== null);
  const isPartial = scan.listed === 'scope' && hasLiveRoot(documents);
  if (!isPartial && !isOpen) return;
  const message = 'the source listed documents of a collection as pages, or did not list the whole source';
  throw new JobFailure('SOURCE_INVALID_OUTPUT', message);
}

// The upstream identity must be the accepted one (a check never changes it).
function refuseOtherBinding(sourceId: string, ctx: AcquireContext, scan: ScanHandle): void {
  const known = ctx.state.sourceIds.find((r) => r.source === sourceId);
  if (!known || known.binding === null || known.binding === scan.binding) return;
  throw new JobFailure(
    'SOURCE_BINDING_CHANGED',
    `source "${sourceId}" is now connected to ${scan.binding ?? 'an unidentified upstream'}, not the accepted ${known.binding}; sync and page-ID reuse are blocked (published pages keep working). Restore the original connection, or configure a new source for the new upstream.`,
    'rejected',
  );
}

// listItems until the discovery is complete: no item twice, no credential value, the pinned revision, a new cursor each
// time.
async function listAll(
  job: JobContext,
  active: CheckedSession,
  scan: ScanHandle,
): Promise<{ items: ItemDescriptor[]; listedModifiedAt: Map<string, string>; seen: Set<string> }> {
  const { redact } = job;
  const leaks = (text: string | null | undefined): boolean => job.secrets.leaks(text);
  const items: ItemDescriptor[] = [];
  const listedModifiedAt = new Map<string, string>(); // native ID → modified time, display only
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const from: string | null = cursor;
    const batch: ItemBatch = await phase('discovery.list', () =>
      operate(
        job,
        'list',
        (op): Promise<unknown> => active.call('listItems', [scan.scanId, from, op]),
        validateItemBatch,
      ),
    );
    count('items.listed', batch.items.length);
    for (const item of batch.items) {
      if (seen.has(item.nativeId))
        throw new JobFailure(
          'SOURCE_INVALID_OUTPUT',
          `discovery listed item ${JSON.stringify(redact(item.nativeId))} twice`,
        );
      const fingerprints = [item.fingerprint, item.editFingerprint];
      if ([item.nativeId, item.revision, item.title, ...fingerprints].some(leaks))
        throw new JobFailure('SOURCE_INVALID_OUTPUT', 'a listed item contains a credential value');
      if (scan.consistency === 'immutable-revision' && item.revision !== null && item.revision !== scan.revision)
        throw new JobFailure(
          'SOURCE_INVALID_OUTPUT',
          `item ${JSON.stringify(item.nativeId)} is listed at revision ${item.revision}, not the pinned ${scan.revision}`,
        );
      seen.add(item.nativeId);
      // Display-only metadata (who changed an item, when) is for the pending view; a sync never keeps it.
      // Only the modified time is remembered, in memory, for CONTENT_PATH_DUPLICATE claimants (path-claims.ts).
      const { modifiedAt, modifiedBy: _modifiedBy, ...kept } = item;
      if (modifiedAt) listedModifiedAt.set(item.nativeId, modifiedAt);
      items.push(kept);
    }
    if (items.length > job.limits.maxItems)
      throw new JobFailure(
        'SOURCE_LIMIT_EXCEEDED',
        `more than ${job.limits.maxItems} items: the discovery is incomplete`,
      );
    if (batch.complete) break;
    if (batch.next === null || cursors.has(batch.next))
      throw new JobFailure('SOURCE_INVALID_OUTPUT', 'discovery repeated a cursor without completing');
    cursors.add(batch.next);
    cursor = batch.next;
  }
  return { items, listedModifiedAt, seen };
}

// ---- identity: a pure decision over the accepted state (re-checked at selection)
async function bindIdentities(
  site: SourceSite,
  job: JobContext,
  ctx: AcquireContext,
  state: AcquireState,
  listed: ListedItems,
  items: ItemDescriptor[],
): Promise<{ requests: BindRequest[]; replace: SyncReplacements; outcome: BindOutcome }> {
  const { source } = job;
  const { diagnostics, pageIds } = state;
  const requests = listed.requests;
  // The single-folder layout publishes front-matter IDs as they are and binds nothing.
  // A new item at the path of a page whose own item is gone takes that page over (page-replace.ts); only with the
  // ledger.
  const replace: SyncReplacements = ctx.ledger
    ? replaceGone(bindPageIds({ sources: site.sources, requests, state: ctx.state }), {
        source: source.id,
        requests,
        items,
        rules: compileRules(source.mappings),
        state: ctx.state,
        previous: ctx.previous ? (await readManifest(site, source.id, ctx.previous.snapshot)).items : [],
      })
    : { outcome: bindAsIs(requests), replacements: [], items, predicted: new Map() };
  const { outcome } = replace;
  for (const r of replace.replacements) diagnostics.push(diag(source, 'sync', '', '', replacementNotice(r)));
  for (const c of outcome.conflicts)
    diagnostics.push(diag(source, 'sync', c.code, c.message, { nativeId: c.nativeId }));
  for (const [key, r] of outcome.assigned) pageIds.set(key, r.pageId);
  return { requests, replace, outcome };
}

type Scoped = Pick<
  Discovered,
  'scope' | 'reasons' | 'retained' | 'baseByNative' | 'siteBlocks' | 'authoringDefault' | 'blocks' | 'deferBase' | 'confirmed' | 'unlisted'
>;

/** What scopeOf decides over: the listing, and whether it was a scoped one (unlisted items kept). */
interface Listing {
  scan: ScanHandle;
  items: ItemDescriptor[];
  gone: (id: string) => boolean;
  siteBlocks: LiveCompilation | undefined;
  unlisted: Set<string>;
  partial: boolean;
}

// ---- scope: which listed items are read in this attempt (a full sync reads every one)
async function scopeOf(
  job: JobContext,
  ctx: AcquireContext,
  state: AcquireState,
  listing: Listing,
): Promise<Scoped> {
  const { scan, items, gone, siteBlocks, unlisted, partial } = listing;
  const { source } = job;
  const { pageIds } = state;
  const report = ctx.report;
  let plan = ctx.plan;
  const reasons = new Map<string, ReadReason[]>();
  const retained = new Set<string>();
  const baseByNative = new Map((plan?.baseline.manifest.items ?? []).map((i) => [i.native_id, i]));
  const fallBack = (code: ScopedFallbackCode, message: string): void => {
    // A scoped listing cannot read every item: the acquisition starts again with the complete one.
    if (partial) throw new RelistNeeded(message);
    if (report && report.fallback === null) report.fallback = { code, message };
    plan = null;
  };
  if (plan && plan.baseline.manifest.binding !== scan.binding)
    fallBack(
      'SCOPED_BASELINE_INCOMPATIBLE',
      'the selected snapshot was made from another upstream binding; every item is read',
    );
  const authoringDefault = siteBlocks?.authoringDefault ?? null;
  // before the fingerprint check: deferral needs a compatible base only
  const deferBase = deferralBase(plan, authoringDefault);
  const unusable = plan ? incrementalProblem(plan, items, authoringDefault) : null;
  if (unusable) fallBack(unusable.code, unusable.message);
  /** Kept items whose unchanged content fingerprint confirms them (verified for publication). */
  const confirmed = new Set<string>();
  if (plan && report) {
    const requested = new Set(report.requested ?? []);
    for (const item of items) {
      const before = baseByNative.get(item.nativeId);
      const pageId = pageIds.get(bindKey(source.id, item.nativeId));
      if (unlisted.has(item.nativeId)) {
        if (pageId === undefined || !before) throw new RelistNeeded(`unlisted item ${item.nativeId} has no kept page`);
        retained.add(item.nativeId); // kept unlisted: not read, not confirmed
        continue;
      }
      const decision = readReasons(plan, item, before, pageId, requested);
      if (decision.why.length) reasons.set(item.nativeId, decision.why);
      else if (pageId !== undefined && before) {
        retained.add(item.nativeId);
        if (decision.confirmed) confirmed.add(item.nativeId);
      }
    }
    report.removed = plan.baseline.manifest.items
      .filter((i) => gone(i.native_id))
      .map((i) => i.native_id)
      .sort(compare);
  }
  const scope: ScopeState = {
    get plan() {
      return plan;
    },
    set plan(next) {
      plan = next;
    },
    fallBack,
  };
  const blocks = sourceBlocksOf(siteBlocks?.pack);
  return { scope, reasons, retained, baseByNative, siteBlocks, authoringDefault, blocks, deferBase, confirmed, unlisted };
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Content operations on live, moved from index.ts: the page list check, the request's precommit
// check (registered per running call, run right before each CAS of its intent), publish, unpublish
// and the full rollback.
import { usesKey } from '../bindings/store.js';
import type { Digest } from '../shared/canonical.js';
import { snapshotItem } from './preview-evidence.js';
import { composedWithLive } from './data-limit.js';
import { classifySelected, type codeDeclarations } from './content-target.js';
import type { IntentTarget, PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { expectedPreview, reviewedPreviews } from './expected-version.js';
import type { reviewedBindings } from './reviewed-bindings.js';
import { required } from './facts.js';
import { differingLookups } from './live-lookups.js';
import type { LiveState } from './live-state.js';
import type { pinPrepare } from './pin-prepare.js';
import { type RegisteredPrecommit, checkedPrecommit, runPrecommitCheck } from './precommit.js';
import type { PublisherCore } from './publisher-core.js';
import type { PagesRequest, RollbackRequest } from './publisher-requests.js';
import { type ObjectWarning, type PublishResult, isSiteReleaseId } from './publisher-types.js';
import { type CodeReleaseId, type OperationId, entryDigest, findEntry, liveEntryDigest } from './records.js';
import { confirmed } from './redirect-review.js';
import { checkCollections, checkExpect, checkInputs, isPageIdList, refuseOtherLive } from './request-checks.js';
import type { PreparedEntry } from './snapshot.js';
import { isSitemapDue } from './sitemap-steps.js';
import type { PublisherSteps } from './step-types.js';
import { type SkippedRecheck, putUpload, referencedObjects } from './upload-session.js';
import * as timings from '../observability/timings.js';

export function checkPages(pages: unknown): string[] {
  if (!isPageIdList(pages) || pages.length === 0) {
    throw new PublishError('PUBLISH_BAD_REQUEST', '`pages` must be a non-empty array of page IDs.');
  }
  return [...new Set(pages)];
}

/** The precommit checks of the running calls, and the run of one right before its intent's CAS. */
export function precommitSteps({ db, ts }: PublisherCore) {
  // Precommit checks of the running calls (functions are never stored in SQLite; the intent records `precommit: true`).
  const precommits = new Map<OperationId, RegisteredPrecommit>();

  // The request's precommit check, bounded (precommit.ts). An intent that recorded a check but has
  // none now (recovery rebuilding the target after a lost CAS) is rejected: it never commits unchecked.
  async function runPrecommit(intent: PublishIntent, target: IntentTarget): Promise<void> {
    const registered = precommits.get(intent.operation_id);
    if (!registered) {
      if (intent.precommit) {
        throw new PublishError(
          'PUBLISH_PRECOMMIT_REJECTED',
          'This operation requires its precommit check, which is not available in this run (recovery after a lost CAS). Nothing was published; run the request again.',
        );
      }
      return;
    }
    const { operation_id: operationId, kind, pages } = intent;
    await runPrecommitCheck(registered, {
      operationId,
      kind,
      channel: required(intent.channel, 'channel', intent),
      pages: [...pages],
      siteRelease: target.site_release,
      generation: target.generation,
      codeRelease: target.code_release,
    });
  }

  // Registers the request's precommit check for the operation (validated in precommit.ts).
  function registerPrecommit(intent: PublishIntent, check: unknown, timeoutMs: unknown): void {
    const registered = checkedPrecommit(check, timeoutMs);
    if (!registered) return;
    precommits.set(intent.operation_id, registered);
    intent.precommit = true;
    db.saveIntent(intent, ts());
  }

  return { precommits, runPrecommit, registerPrecommit };
}

type BuildTarget = { buildTarget: (intent: PublishIntent, live: LiveState) => Promise<void> };

export type UnpublishSteps = Pick<PublisherSteps, 'newIntent' | 'progress' | 'guarded' | 'requireLive' | 'setBase'> &
  Pick<PublisherSteps, 'commitLoop' | 'selectRedirects'> &
  ReturnType<typeof expectedPreview> &
  BuildTarget;

/** `unpublish`: pages taken off live. */
export function unpublishOp(steps: UnpublishSteps) {
  const { newIntent, progress, guarded, requireLive, setBase, buildTarget, commitLoop } = steps;

  async function unpublish(request: PagesRequest = {}): Promise<PublishResult> {
    const { pages, requestedBy, expectLive } = request;
    const intent = newIntent('unpublish', { requestedBy, pages: Array.isArray(pages) ? [...new Set(pages)] : [] });
    if (request.includeRedirects) intent.redirect_requested = true;
    progress(intent, 'validating');
    return guarded(intent, async () => {
      intent.pages = checkPages(pages);
      const live = await requireLive();
      refuseOtherLive(intent, expectLive, live);
      setBase(intent, live);
      if (request.includeRedirects === true) {
        const expect = checkExpect(request.expect);
        if (expect) {
          intent.expect = expect;
          await steps.checkExpectedPreview(expect, checkInputs(request.inputs), live);
        }
        await steps.selectRedirects(intent, live, request);
      }
      for (const pageId of intent.pages) {
        if (!findEntry(live.cr, pageId))
          throw new PublishError('PUBLISH_NOT_LIVE', `Page "${pageId}" is not live; nothing to unpublish.`);
      }
      intent.selected = intent.pages.map((pageId) => ({
        page_id: pageId,
        base_entry: liveEntryDigest(live.cr, pageId),
        base_path: required(findEntry(live.cr, pageId), `live entry of ${pageId}`, intent).path, // checked above
        snapshot_entry: 'absent',
      }));
      await buildTarget(intent, live);
      return commitLoop(intent);
    });
  }

  return { unpublish };
}

export type RollbackSteps = Pick<PublisherSteps, 'newIntent' | 'guarded' | 'terminal' | 'requireLive' | 'setBase'> &
  Pick<PublisherSteps, 'walkChain' | 'commitLoop'> &
  BuildTarget;

/** `rollback`: live goes back to the (content, code) pair of a committed site release. */
export function rollbackOp({ site }: PublisherCore, steps: RollbackSteps) {
  const { newIntent, guarded, terminal, requireLive, setBase, walkChain, buildTarget, commitLoop } = steps;

  async function rollback({ to, requestedBy, expectLive }: RollbackRequest = {}): Promise<PublishResult> {
    const intent = newIntent('rollback_full', { requestedBy, rollbackTo: typeof to === 'string' ? to : null });
    return guarded(intent, async () => {
      if (!isSiteReleaseId(to))
        throw new PublishError('PUBLISH_BAD_REQUEST', '`to` must be a site release ID (sr_<32 hex>).');
      const live = await requireLive();
      refuseOtherLive(intent, expectLive, live);
      setBase(intent, live);
      const chain = await walkChain(live.srId, null);
      const found = chain.visited.find((item) => item.id === to);
      if (!found) {
        throw new PublishError('PUBLISH_ROLLBACK_TARGET_UNKNOWN', `${to} is not on the committed chain of ${site}.`);
      }
      if (
        found.record.content_release === live.sr.content_release &&
        found.record.code_release === live.sr.code_release &&
        found.record.redirects?.digest === live.sr.redirects?.digest &&
        differingLookups(found.record, live.sr).length === 0
      ) {
        return terminal(intent, 'noop', null, `Live already serves the (content, code) pair of ${to}.`);
      }
      await buildTarget(intent, live);
      return commitLoop(intent);
    });
  }

  return { rollback };
}

// The prepared pages as the intent's snapshot, and each one's live version as its base.
function recordSelection(intent: PublishIntent, live: LiveState, prepared: readonly PreparedEntry[]): void {
  intent.snapshot = prepared.map(snapshotItem);
  intent.selected = prepared.map((p) => ({
    page_id: p.entry.page_id,
    base_entry: liveEntryDigest(live.cr, p.entry.page_id),
    base_path: findEntry(live.cr, p.entry.page_id)?.path ?? null,
    snapshot_entry: entryDigest(p.entry, p.htmlContract),
  }));
}

// Data checks before any store write: a path owned by a live page that is not in this publication.
function refuseTakenPaths(intent: PublishIntent, live: LiveState): void {
  const publishing = new Set(intent.pages);
  for (const snap of required(intent.snapshot, 'snapshot', intent)) {
    const owner = live.cr.entries[snap.path];
    if (owner && owner.page_id !== snap.page_id && !publishing.has(owner.page_id)) {
      throw new PublishError(
        'PUBLISH_PATH_TAKEN',
        `Path ${snap.path} is owned by live page "${owner.page_id}"; page "${snap.page_id}" cannot take it. Unpublish or move "${owner.page_id}" first.`,
      );
    }
  }
}

// The prepared pages that are not live as they are (path and entry).
function changingEntries(prepared: readonly PreparedEntry[], live: LiveState): PreparedEntry[] {
  const isLive = (p: PreparedEntry) => {
    const current = findEntry(live.cr, p.entry.page_id);
    if (!current || current.path !== p.path) return false;
    return entryDigest(current.entry, live.cr.html_contract) === entryDigest(p.entry, p.htmlContract);
  };
  return prepared.filter((p) => !isLive(p));
}

// Pages that went live while new code waits in the reviewed preview: said in the result.
function isCommitted(out: PublishResult): boolean {
  return ['committed', 'done', 'invalidation_pending'].includes(out.state);
}

function notePendingCode(out: PublishResult, pendingCode: CodeReleaseId | null | undefined, live: LiveState): void {
  if (!pendingCode || !isCommitted(out)) return;
  const note = `New code ${pendingCode} is waiting in preview; these pages went live on the current live code ${live.sr.code_release}, not as previewed. Release the new code to publish them as previewed.`;
  out.message = [out.message, note].filter(Boolean).join(' ');
}

function appendNote(out: PublishResult, note: string): void {
  out.message = [out.message, note].filter(Boolean).join(' ');
}

function missingObjectsNote(missing: readonly string[]): string {
  return (
    `RELEASE_OBJECT_MISSING: the committed release lists ${missing.join(', ')}, which the store had when this ` +
    'publish checked it and does not have now. Live answers 503 for it until the object is back. Nothing in ' +
    "Foliwake deletes stored objects: report this with the store's logs."
  );
}

function recheckFailedNote(unchecked: SkippedRecheck['unchecked']): string {
  const keys = unchecked.map(({ key, reason }) => `${key} (${reason})`).join(', ');
  return (
    'RELEASE_OBJECT_RECHECK_FAILED: the release is committed, but whether these files it lists are still ' +
    `in the store could not be checked: ${keys}.`
  );
}

// After a live commit: an object the upload skipped because the store had it (upload-session.ts head
// first) and that is gone now is reported loudly. Nothing deletes objects, so this is a check of that rule.
// The commit stands whatever this check finds; a key whose check failed is reported, never thrown.
async function noteSkippedRecheck(out: PublishResult, recheck: () => Promise<SkippedRecheck>): Promise<void> {
  if (!isCommitted(out)) return;
  const { missing, unchecked } = await recheck();
  if (missing.length > 0) appendNote(out, missingObjectsNote(missing));
  if (unchecked.length > 0) appendNote(out, recheckFailedNote(unchecked));
  const warnings = objectWarnings(missing, unchecked);
  if (warnings.length > 0) out.objectWarnings = warnings;
}

// The same findings, structured for callers that do not show `message` (the integration API).
function objectWarnings(missing: readonly string[], unchecked: SkippedRecheck['unchecked']): ObjectWarning[] {
  const warnings: ObjectWarning[] = [];
  if (missing.length > 0) warnings.push({ code: 'RELEASE_OBJECT_MISSING', keys: [...missing] });
  if (unchecked.length > 0) warnings.push({ code: 'RELEASE_OBJECT_RECHECK_FAILED', keys: unchecked.map((u) => u.key) });
  return warnings;
}

export type PublishSteps = Pick<PublisherSteps, 'newIntent' | 'progress' | 'guarded' | 'terminal' | 'requireLive'> &
  Pick<PublisherSteps, 'setBase' | 'uploadSession' | 'forEachBounded' | 'commitLoop' | 'checkDataLimit'> &
  Pick<ReturnType<typeof precommitSteps>, 'precommits' | 'registerPrecommit'> &
  Pick<ReturnType<typeof reviewedPreviews>, 'comparePreviewed'> &
  Pick<PublisherSteps, 'selectRedirects' | 'selectLookups'> &
  ReturnType<typeof expectedPreview> &
  ReturnType<typeof reviewedBindings> &
  ReturnType<typeof pinPrepare> &
  ReturnType<typeof codeDeclarations> &
  BuildTarget;

/** `publish`: pages from the content root go live, optionally exactly as a reviewed preview showed them. */
export function publishOp({ db, ts }: PublisherCore, steps: PublishSteps) {
  const { newIntent, progress, guarded, terminal, requireLive, setBase, uploadSession, forEachBounded } = steps;
  const { commitLoop, precommits, registerPrecommit, comparePreviewed, checkExpectedPreview } = steps;
  const { pinAndPrepare, pinReviewed, assertCodeDeclares, buildTarget, checkDataLimit } = steps;

  async function publish(request: PagesRequest = {}): Promise<PublishResult> {
    const { pages, requestedBy, includeRedirects } = request;
    const intent = newIntent('content_publish', {
      requestedBy,
      pages: Array.isArray(pages) ? [...new Set(pages)] : [],
    });
    if (includeRedirects) intent.redirect_requested = true;
    progress(intent, 'validating');
    return guarded(intent, async () => {
      registerPrecommit(intent, request.precommit, request.precommitTimeoutMs);
      const collections = checkCollections(request.collections);
      if (collections.length > 0) intent.collections = collections;
      const mayNameNoPage = includeRedirects === true || collections.length > 0;
      const namesNoPage = mayNameNoPage && Array.isArray(pages) && pages.length === 0;
      intent.pages = namesNoPage ? [] : checkPages(pages);
      const expect = checkExpect(request.expect);
      const inputs = checkInputs(request.inputs);
      if (expect) intent.expect = expect;
      if (inputs) intent.inputs = inputs;
      const live = await timings.phase('live.read', () => requireLive());
      refuseOtherLive(intent, request.expectLive, live);
      setBase(intent, live);
      const reviewed = expect
        ? await timings.phase('expect.check', () => checkExpectedPreview(expect, inputs, live))
        : null;
      if (includeRedirects === true) await steps.selectRedirects(intent, live, request);
      if (collections.length > 0) await steps.selectLookups(intent, live);
      const compilation = live.sr.code_release;
      // A reviewed page with a binding is built from the versions it was reviewed with, checked first (§6.7).
      const pins = reviewed && expect ? await pinReviewed(reviewed, expect, intent.pages, compilation) : null;
      const prepare = () => pinAndPrepare(intent, { pageIds: intent.pages, keyPrefix: '', compilation, ...pins });
      const { prepared } = namesNoPage ? { prepared: [] } : await timings.phase('content.prepare', prepare);
      if (expect && reviewed) comparePreviewed(prepared, reviewed, expect);

      recordSelection(intent, live, prepared);
      db.saveIntent(intent, ts());

      refuseTakenPaths(intent, live);
      if (classifySelected(intent, live).allSatisfied && !isSitemapDue(intent, live.sr)) {
        confirmed(intent, []);
        return terminal(intent, 'noop', null, 'Live already has these page versions; nothing to commit.');
      }
      const changing = changingEntries(prepared, live);
      await assertCodeDeclares(
        live.sr.code_release,
        changing.map((p) => p.entry),
      ); // before any upload
      checkDataLimit(composedWithLive(live.cr, prepared)); // before any upload

      progress(intent, 'uploading');
      timings.count('pages.prepared', prepared.length);
      timings.count('pages.changing', changing.length);
      const session = uploadSession(referencedObjects(live.cr, '')); // the live release's objects: read first
      for (const digest of pins?.reviewedAssets.verified ?? []) {
        session.markVerified(usesKey('assets', digest as Digest), digest);
      }
      await timings.phase('upload.content', () =>
        forEachBounded(
          changing.flatMap((p) => p.uploads),
          (item) => putUpload(session, item),
        ),
      );
      await timings.phase('records', () => buildTarget(intent, live));
      const out = await commitLoop(intent);
      notePendingCode(out, reviewed?.pendingCode, live);
      await noteSkippedRecheck(out, () => session.recheckSkipped(forEachBounded));
      return out;
    }).finally(() => precommits.delete(intent.operation_id));
  }

  return { publish };
}

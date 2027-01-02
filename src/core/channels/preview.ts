// `channels.preview`: rebuild the preview from the
// selected sources, through the same engine path as the CLI's and the admin's preview
// (src/operations/content-operation.ts). It needs `expect.preview`: the preview the caller
// saw. With `code`, the pages are compiled against a pushed commit, prepared on the server
// from its bundle (preview-code.ts); live code is not changed, except that a site without any
// release gets its release 1 from it.
import path from 'node:path';
import type { z } from 'zod';

import { readPreviewPin } from '../../operations/content-operation.js';
import { openDatabase } from '../../publish/db.js';
import type { CredentialedSite, Site } from '../../sites/config.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { refusal, toCoreFailure } from '../errors.js';
import { type Grant, requireGrant, requireSiteAccess } from '../grants.js';
import type { Handler, Work, WorkContext } from '../operations/executor.js';
import { executorOf } from '../operations/executor-of.js';
import { SITE_NO_RELEASE, afterReleaseOne, foundNoRelease } from '../operations/release-one.js';
import type { Operation } from '../operations/schemas.js';
import { openOperationTable } from '../operations/table.js';
import { type CoreRuntime, type CoreSite, runsContent } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { bundlesInUse, dropPreviewBundle, keepPreviewBundle, reclaimBundles } from './preview-bundles.js';
import { pushedCode, refusedBeforeRecord } from './preview-code.js';
import { outcomeOf } from './publisher-work.js';
import { type previewInput, previewWork } from './schemas.js';

type Context = { runtime: CoreRuntime; grant: Grant | null };
type PreviewInput = z.output<typeof previewInput>;
type PreviewWork = z.output<typeof previewWork>;
type Build = (onStarted: (operationId: string) => void) => Promise<Work>;

const NO_PREVIEWS = 'This server does not build previews through core.';
const NO_PUSHED_CODE = 'This server does not build previews of pushed code.';
const BEING_ACCEPTED = 'Another preview of this site is being accepted; try again.';
const UNREADABLE = 'The current preview of this site cannot be read; try again.';
const CHANGED_SINCE = 'The preview changed since you read it; read it again and preview again.';
const CHANGED_MEANWHILE = 'The preview changed while this one was built; read it again and preview again.';

export async function submitPreview(ctx: Context, input: PreviewInput): Promise<Operation> {
  const site = await requireSiteAccess(ctx, input.site, 'preview');
  // Pushed code is prepared on the server: only who may prepare code may bring it (again when it runs).
  if (input.code) await requireSiteAccess(ctx, input.site, 'code.prepare');
  if (!runsContent(ctx.runtime, 'preview')) throw refusal('PREVIEW_UNAVAILABLE', 'refused', NO_PREVIEWS);
  if (input.code && !runsContent(ctx.runtime, 'pushed-code'))
    throw refusal('PREVIEW_UNAVAILABLE', 'refused', NO_PUSHED_CODE);
  const settings = await ctx.runtime.siteSettings(site.id);
  // Under one lock per site: bundles no unfinished preview names are reclaimed, this one is kept, and the
  // operation accepted; nothing can fall between.
  const lock = path.join(settings.stateDir, 'preview-code.lock');
  return withFileLock(lock, () => acceptPreview(ctx, site, settings, input)).catch((error: unknown) => {
    throw error instanceof FileLockBusy ? refusal('PREVIEW_BUSY', 'busy', BEING_ACCEPTED) : error;
  });
}

async function acceptPreview(ctx: Context, site: CoreSite, settings: Site, input: PreviewInput): Promise<Operation> {
  const { stateDir, dbPath } = settings;
  const { pages, expect, code: pushed, includeRedirects, collections } = input;
  const more = { ...(includeRedirects ? { includeRedirects } : {}), ...(collections ? { collections } : {}) };
  const table = await openOperationTable(dbPath);
  let kept: string | null = null;
  try {
    const inUse = bundlesInUse(table, site.id);
    await reclaimBundles(stateDir, inUse);
    if (pushed) kept = await keepPreviewBundle(stateDir, pushed.bundle, input.idempotencyKey);
    const code = pushed && kept ? { commit: pushed.commit, bundleId: kept } : null;
    const operation = await executorOf(ctx.runtime).submit({
      runtime: ctx.runtime,
      grant: requireGrant(ctx.grant),
      site,
      kind: 'preview',
      input: previewWork.parse({ site: site.id, pages, expect, code, ...more }),
      idempotencyKey: input.idempotencyKey ?? null,
    });
    // A repeated request answers its earlier operation: if that one is over, its bundle is not needed.
    const over = !['queued', 'running'].includes(operation.state);
    if (kept && over && !inUse.has(kept)) await dropPreviewBundle(stateDir, kept);
    return operation;
  } catch (error) {
    if (kept && !bundlesInUse(table, site.id).has(kept)) await dropPreviewBundle(stateDir, kept);
    throw error;
  } finally {
    table.close();
  }
}

async function requireExpectedPreview(site: CredentialedSite, expected: string | null): Promise<void> {
  const current = await readPreviewPin(site);
  if (current === undefined) throw refusal('PREVIEW_UNREADABLE', 'unavailable', UNREADABLE);
  if (current !== expected) throw refusal('PREVIEW_CHANGED', 'conflict', CHANGED_SINCE);
}

/** Marks the precommit refusal of a preview whose expected preview moved on while it was built. */
const MOVED_ON = 'foliwake: the preview moved on';

/** Builds the preview with that code. `onStarted`: its engine record exists, and only that says what became of it. */
async function buildPreview(
  work: WorkContext,
  site: CredentialedSite,
  { pages, expect, includeRedirects, collections }: PreviewWork,
  compilationCode: string | null,
  onStarted: (operationId: string) => void,
): Promise<Work> {
  work.stage('validating');
  const { result, refresh, warnings } = await work.runtime.runContent!(site.id, {
    kind: 'preview',
    pages,
    requestedBy: work.principal,
    wait: true,
    compilationCode,
    ...(includeRedirects ? { includeRedirects } : {}),
    ...(collections ? { collections } : {}),
    linkIntent: (db, intent) => {
      work.linkIntent(db, intent.operation_id);
      onStarted(intent.operation_id);
    },
    // The expectation holds at the commit itself: right before the preview CAS (and again after a rebase).
    precommit: async () => {
      if ((await readPreviewPin(site)) !== expect.preview) throw new Error(MOVED_ON);
    },
  });
  // The publisher refused before its CAS: nothing was committed, so a definite failure (not `unknown`).
  if (result.code === 'PUBLISH_PRECOMMIT_REJECTED' && (result.message ?? '').includes(MOVED_ON)) {
    const { coreError } = refusal('PREVIEW_CHANGED', 'conflict', CHANGED_MEANWHILE);
    return { outcome: { state: 'failed', error: coreError } };
  }
  const scrub = scrubberFor(work.site.privateValues);
  const settled = outcomeOf(result, scrub, { warnings: warnings.map(scrub) });
  if (settled.state !== 'succeeded' || !refresh) return { outcome: settled };
  if (refresh.state !== 'pending') {
    return { outcome: { ...settled, delivery: { state: refresh.state === 'done' ? 'done' : 'not_required' } } };
  }
  return { outcome: { ...settled, delivery: { state: 'pending', reason: scrub(refresh.reason ?? 'not finished') } } };
}

/** The preview after its release 1: a failure says that live changed all the same. */
async function buildOnReleaseOne(work: WorkContext, build: Build): Promise<Work> {
  let started = false;
  try {
    const built = await build(() => (started = true));
    const { outcome } = built;
    if (outcome.state !== 'failed' || !outcome.error) return built;
    return { ...built, outcome: { ...outcome, error: afterReleaseOne(outcome.error) } };
  } catch (error) {
    if (started) throw error; // recovery reads the preview's own record, and says the same of release 1
    work.runtime.logDetail(String(error instanceof Error ? error.stack : error));
    return { outcome: { state: 'failed', error: afterReleaseOne(toCoreFailure(error).coreError) } };
  }
}

/** Whether the publisher's record of this preview says that it found no live release. */
function recordedNoRelease(site: CredentialedSite, operationId: string): boolean {
  const db = openDatabase(site.dbPath);
  try {
    const intent = db.loadIntentFacts(operationId);
    return intent !== null && foundNoRelease(intent);
  } finally {
    db.close();
  }
}

/**
 * A preview on live code. On a site without any, it fails before it starts (no bindings yet) or the publisher
 * records that there is nothing to build on (a first code that could not be prepared left the bindings): both are
 * told as the missing release. Asked only then, so an ordinary preview makes no request for it.
 */
async function buildOnLiveCode(site: CredentialedSite, build: Build): Promise<Work> {
  let recorded: string | null = null;
  try {
    const built = await build((operationId) => (recorded = operationId));
    const missing = recorded !== null && built.outcome.state === 'failed' && recordedNoRelease(site, recorded);
    return missing ? { outcome: { state: 'failed', error: SITE_NO_RELEASE } } : built;
  } catch (error) {
    throw recorded === null ? await refusedBeforeRecord(site, error) : error;
  }
}

export const previewHandler: Handler = async (work) => {
  const input = previewWork.parse(work.input);
  const site = await credentialedSite(work.runtime, work.site.id);
  const buildWith =
    (compilationCode: string | null): Build =>
    (onStarted) =>
      buildPreview(work, site, input, compilationCode, onStarted);
  try {
    await requireExpectedPreview(site, input.expect.preview);
    if (!input.code) return await buildOnLiveCode(site, buildWith(null));
    const code = await pushedCode(work, site, input.code);
    if ('refused' in code) return { outcome: code.refused };
    const build = buildWith(code.compilationCode);
    return code.releaseOne ? await buildOnReleaseOne(work, build) : await build(() => {});
  } finally {
    if (input.code) await dropPreviewBundle(site.stateDir, input.code.bundleId).catch(() => {});
  }
};

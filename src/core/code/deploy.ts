// The work of `code.deploy` (schemas.ts): prepare, rebuild in preview and, for `codeRelease: auto`,
// release after the automatic checks. One deploy of a site at a time (a lock in its state folder);
// each step is the engine's own operation with its own checks, and the release names exactly the
// preview and code this deploy prepared, so it never releases anything else. Every answer is also
// kept as the site's last deploy (deploy-record.ts), which `sites.status` shows. While it runs it is a
// row of the operations table with its steps and progress (deploy-operation.ts).

import { isFreshSite } from '../../operations/site-creation.js';
import { CONTENT_ONLY } from '../../publish/pending-code.js';
import { type SiteReleaseId, type SiteReleaseRecord, refKey, siteReleaseKey } from '../../publish/records.js';
import type { CredentialedSite } from '../../sites/config.js';
import { openStore } from '../../store/index.js';
import type { MigrationReview } from '../../publish/index.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { withCapabilitySession } from '@foliwake/versioned-repository/store';
import { progress, progressStep, progressWaiting } from '../../observability/progress.js';
import { type TimingReport, phase, timingsActive, withTimings } from '../../observability/timings.js';
import type { PublishProgress } from '../../publish/index.js';
import { objectConcurrencyOf } from '../../publish/object-copy.js';
import { refusal, toCoreFailure } from '../errors.js';
import type { Grant } from '../grants.js';
import { commitMigration, prepareMigration } from '../migration/run.js';
import type { OperationResult } from '../operation-result.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { type Scrub, scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { type Fence, asDeployOperation, deployLockOf } from './deploy-operation.js';
import { writeDeployRecord } from './deploy-record.js';
import { withSiteCheckout } from './checkout.js';
import { ensureRevision } from './fetch-revision.js';
import type { CodeDeploy, codeDeployInput } from './schemas.js';
import type { z } from 'zod';
import { passPublishingGateAt } from '../sites/storage/publishing-gate.js';

type Gate = CodeDeploy['gates'][number];

const RELEASED: ReadonlySet<string> = new Set(['committed', 'invalidation_pending', 'done']);
/** How long a deploy waits for another deploy of the same site, and then for the site's checkout. */
const LOCK_WAIT_MS = 10 * 60 * 1000;

/** The timing phase of each step, and the step's name in the answer's `timings` and the operation's steps. */
const STEPS = { 'deploy.code-prepare': 'codePrepare', 'deploy.live-check': 'liveCheck', 'deploy.rebuild': 'rebuild', 'deploy.review': 'review', 'deploy.release': 'release' } as const;

/**
 * One step of the deploy: its timing phase and its progress (running, then succeeded or failed). It
 * starts only while the deploy's operation is still its own (`fence` throws DEPLOY_CLAIM_LOST otherwise).
 */
const step = <T>(fence: Fence, name: keyof typeof STEPS, fn: () => Promise<T>): Promise<T> => progressStep(STEPS[name], () => phase(name, async () => {
  fence();
  return fn();
}));

/** The rebuild's pages built so far, as the publisher reports them. */
const pagesBuilt = (event: PublishProgress): void => {
  if (event.built) progress({ step: 'rebuild', done: event.built.done, total: event.built.total, unit: 'pages' });
};

const list = (ids: readonly string[]) => (ids.length > 10 ? `${ids.slice(0, 10).join(', ')} and ${ids.length - 10} more` : ids.join(', '));

/** The automatic checks before a release: every page built, none with problems, the code fits them, the prepare is what is in preview, no data read again. */
export function deployGates(input: { rev: string; codeRelease: string; previewRelease: string }, preview: { site_release: string; code_release: string; preview_update?: string; source_revision?: string } | null, review: MigrationReview, scrub: Scrub): Gate[] {
  const prepared = preview !== null && preview.site_release === input.previewRelease && preview.code_release === input.codeRelease && preview.preview_update === 'migration' && review.migration && preview.source_revision === `git:${input.rev}`;
  return [
    { gate: 'prepared', ok: prepared, detail: prepared ? `The preview is the rebuild this deploy prepared (${input.previewRelease} with ${input.codeRelease}).` : `The preview is no longer the rebuild this deploy prepared (now ${preview?.site_release ?? 'none'}).` },
    {
      gate: 'pages',
      ok: review.notBuilt.length === 0 && review.added.length === 0,
      detail: review.notBuilt.length > 0 ? `Live pages not built against the new code: ${list(review.notBuilt)}.` : review.added.length > 0 ? `Pages not on live would join it: ${list(review.added)}.` : `Every page was built (${review.pages}).`,
    },
    { gate: 'problems', ok: review.problems.length === 0, detail: review.problems.length === 0 ? 'No page shows a problem.' : `Pages with blocks this code cannot build: ${list(review.problems.map((p) => `${p.page} (${p.problems.join(', ')})`))}.` },
    {
      gate: 'contract',
      ok: review.contract === null,
      detail:
        review.contract === null
          ? 'The code declares every block, component and template the pages use.'
          : messageScrub(scrub)(review.contract),
    },
    { gate: 'live', ok: review.preparedOn === review.liveSiteRelease, detail: review.preparedOn === review.liveSiteRelease ? `Live is still ${review.liveSiteRelease}, as when the pages were rebuilt.` : `Live changed since the rebuild (now ${review.liveSiteRelease}).` },
    dataGate(review),
  ];
}

/**
 * Pages whose data the rebuild read again under the new code (structured-content.md §6.8), and pages whose pictures
 * or linked files of the media catalog changed since they went live (media-catalog.md §7.4): a person reviews them.
 */
function dataGate(review: MigrationReview): Gate {
  const held = [refreshedDetail(review), picturesDetail(review)].filter((detail) => detail !== null);
  if (held.length === 0) return { gate: 'data', ok: true, detail: 'Every page shows the data it shows on live.' };
  return { gate: 'data', ok: false, detail: held.join(' ') };
}

function picturesDetail({ picturesChanged: pages }: MigrationReview): string | null {
  if (pages.length === 0) return null;
  return (
    'These pages link other files or show other pictures of the media catalog than live does; review them in the ' +
    `preview and release by hand: ${list(pages)}.`
  );
}

function refreshedDetail(review: MigrationReview): string | null {
  const refreshed = review.dataRefreshed;
  if (refreshed.length === 0) return null;
  const what = refreshed.map(({ collection, pages }) => `"${collection}" (${list(pages)})`).join('; ');
  return (
    'The new code reads these collections under other rules, so these pages show data read again; review them in the ' +
    `preview and release by hand: ${what}.`
  );
}

function answerOf(input: z.output<typeof codeDeployInput>, mode: CodeDeploy['mode'], operation: string): CodeDeploy {
  return { result: 'failed', mode, revision: input.rev, codeRelease: null, previewRelease: null, expect: null, siteRelease: null, previousSiteRelease: null, code: null, reason: null, gates: [], rebuild: null, release: null, at: new Date().toISOString(), operation };
}

async function failureOf(error: unknown): Promise<{ code: string; message: string }> {
  const { coreError } = toCoreFailure(error);
  return { code: coreError.code, message: coreError.message };
}

// Live as stored (refs/live.json and the site release records): the live release, and the release that
// made its code live — live itself, or the newest one before the content publications on top of it
// (they keep live's code and carry no commit or sequence). Null when it cannot be read, and when live
// does not run `codeRelease` (then no release of the chain can be this deploy's: nothing more is read).
async function liveCode(config: CredentialedSite, codeRelease: string): Promise<{ id: string; record: SiteReleaseRecord; codeFrom: SiteReleaseRecord } | null> {
  try {
    const store = openStore(config.store);
    const read = async (key: string): Promise<unknown> => {
      const got = await store.get(key);
      return got.status === 'ok' ? JSON.parse(got.body.toString('utf8')) : null;
    };
    const id = ((await read(refKey('live'))) as { site_release?: unknown } | null)?.site_release;
    if (typeof id !== 'string') return null;
    const record = (await read(siteReleaseKey(id as SiteReleaseId))) as SiteReleaseRecord | null;
    if (record?.code_release !== codeRelease) return null;
    let codeFrom: SiteReleaseRecord | null = record;
    for (let guard = 0; codeFrom && CONTENT_ONLY.has(codeFrom.operation.kind) && codeFrom.parent && guard < 10000; guard++) {
      codeFrom = (await read(siteReleaseKey(codeFrom.parent))) as SiteReleaseRecord | null;
    }
    return record && codeFrom ? { id, record, codeFrom } : null;
  } catch {
    return null;
  }
}

/**
 * This very deploy is live already (a re-run after success, or a retry after a crash once its release
 * committed, also with content published since): live runs exactly this code, and the release that made
 * it live is a code deploy's release (`site_migration`) of this code from exactly this commit with exactly
 * this deployment sequence. Code IDs name artifact contents, so the same code from another commit, or
 * another sequence, is NOT this deploy: it goes through prepare, checks and commit (which records the new
 * commit, or refuses an older sequence as superseded).
 */
async function alreadyLive(config: CredentialedSite, input: z.output<typeof codeDeployInput>, codeRelease: string): Promise<Partial<CodeDeploy> | null> {
  const live = await liveCode(config, codeRelease);
  if (live === null) return null;
  const { record, codeFrom } = live;
  const same = record.code_release === codeRelease && codeFrom.operation.kind === 'site_migration' && codeFrom.code_release === codeRelease
    && codeFrom.source_revision === `git:${input.rev}` && (input.sequence === undefined || codeFrom.code_sequence === input.sequence);
  if (!same) return null;
  return { result: 'released', siteRelease: live.id, previousSiteRelease: record.parent, code: 'ALREADY_LIVE', reason: 'This deploy is live already (an earlier run of it released this code from this commit with this sequence); nothing was rebuilt or committed again.' };
}

async function prepareCode(
  runtime: CoreRuntime,
  config: CredentialedSite,
  site: CoreSite,
  grant: Grant,
  rev: string,
  scrub: Scrub,
) {
  const sha = await ensureRevision(runtime, site, rev, { deploy: true }, config); // a commit of the deploy branch
  const publisher = await runtime.openPublisher(site.id, { checkout: config });
  try {
    const prepared = await publisher.prepareCode({ rev: sha, requestedBy: grant.principal });
    return {
      state: prepared.state,
      code: prepared.code ?? null,
      message: prepared.message == null ? null : messageScrub(scrub)(prepared.message),
      codeRelease: prepared.codeRelease ?? null,
      sourceRevision: prepared.sourceRevision ?? null,
    };
  } finally {
    publisher.close();
  }
}

async function review(runtime: CoreRuntime, site: CoreSite, previewRelease: string) {
  const publisher = await runtime.openPublisher(site.id, {});
  try {
    return { preview: await publisher.previewVersion(), review: await publisher.reviewMigration(previewRelease) };
  } finally {
    publisher.close();
  }
}

async function run(runtime: CoreRuntime, site: CoreSite, grant: Grant, input: z.output<typeof codeDeployInput>, answer: CodeDeploy, scrub: Scrub, authorizeRelease: () => Promise<void>, fence: Fence): Promise<CodeDeploy> {
  const config = await credentialedSite(runtime, site.id);
  if (await isFreshSite(config)) return { ...answer, code: 'DEPLOY_NO_LIVE', reason: 'The site has no live release yet: create it first (`code prepare` makes release 1). Nothing was changed.' };

  const prepareAlone = () =>
    withSiteCheckout(runtime, config, () => prepareCode(runtime, config, site, grant, input.rev, scrub), LOCK_WAIT_MS);
  const notPrepared = async (error: unknown) => {
    const failure = await failureOf(error);
    return { state: 'failed', ...failure, codeRelease: null, sourceRevision: null };
  };
  const code = await step(fence, 'deploy.code-prepare', prepareAlone).catch(notPrepared);
  if (code.state !== 'done' || !code.codeRelease) return { ...answer, code: code.code ?? 'CODE_PREPARE_FAILED', reason: `code prepare failed: ${code.message ?? 'no message'} Live and preview are unchanged.` };
  if (code.sourceRevision !== `git:${input.rev}`) return { ...answer, codeRelease: code.codeRelease, code: 'CODE_REVISION_MISMATCH', reason: `code prepare captured ${code.sourceRevision ?? 'no commit'}, not git:${input.rev}. Live and preview are unchanged.` };
  answer.codeRelease = code.codeRelease;
  const codeRelease = code.codeRelease;

  // Idempotent: this exact code is live already (a re-run after a successful deploy, or after a crash
  // once the release committed). Nothing is rebuilt or committed again; the caller finishes any cache
  // refresh still owed (the forced command runs `operation recover --wait`).
  const already = await step(fence, 'deploy.live-check', () => alreadyLive(config, input, codeRelease));
  if (already) return { ...answer, ...already };

  let rebuild: OperationResult;
  try {
    rebuild = await step(fence, 'deploy.rebuild', () => prepareMigration(runtime, site, grant, { site: site.id, code: codeRelease, sourceRevision: input.rev }, pagesBuilt));
  } catch (error) {
    const failed = await failureOf(error);
    return { ...answer, code: failed.code, reason: `The pages could not be rebuilt against this code: ${failed.message} Live is unchanged.` };
  }
  answer.rebuild = rebuild;
  if (rebuild.state !== 'done' || !rebuild.siteRelease) {
    return { ...answer, code: rebuild.code ?? 'REBUILD_FAILED', reason: `The pages could not be rebuilt against this code: ${rebuild.message ?? 'no message'} Live is unchanged; fix the frontend on a branch (its branch preview shows the same problem) or the content.` };
  }
  Object.assign(answer, { result: 'prepared', previewRelease: rebuild.siteRelease, expect: `${rebuild.siteRelease}@${code.codeRelease}` });
  if (answer.mode === 'manual') return { ...answer, reason: 'This site releases new code by hand (codeRelease: manual): review the preview, then Release it in the admin.' };

  const previewRelease = rebuild.siteRelease;
  const read = await step(fence, 'deploy.review', () => review(runtime, site, previewRelease));
  answer.gates = deployGates({ rev: input.rev, codeRelease: code.codeRelease, previewRelease: rebuild.siteRelease }, read.preview, read.review, scrub);
  const failed = answer.gates.filter((g) => !g.ok);
  if (failed.length > 0) return { ...answer, code: 'RELEASE_HELD', reason: `Not released: ${failed.map((g) => g.detail).join(' ')} The new code waits in preview; live is unchanged. Fix it and push again, or release it by hand in the admin.` };

  let release: OperationResult;
  try {
    await authorizeRelease(); // again right before the commit: the grant may have changed since the deploy began
    const expect = { preview: previewRelease, code: code.codeRelease };
    release = await step(fence, 'deploy.release', () => commitMigration(runtime, site, grant, { site: site.id, expect, ...(input.sequence === undefined ? {} : { sequence: input.sequence }) }));
  } catch (error) {
    const refused = await failureOf(error);
    return { ...answer, code: refused.code, reason: `The release was refused: ${refused.message} The new code waits in preview; live is unchanged.` };
  }
  answer.release = release;
  if (release.state === 'noop') {
    // Committed by an earlier attempt of this deploy meanwhile: the same code and sequence are live.
    const now = await alreadyLive(config, input, code.codeRelease);
    if (now) return { ...answer, ...now };
  }
  if (!RELEASED.has(release.state)) return { ...answer, code: release.code ?? 'RELEASE_REFUSED', reason: `The release was refused (${release.state}): ${release.message ?? 'no message'} The new code waits in preview; live is unchanged.` };
  return { ...answer, result: 'released', siteRelease: release.siteRelease, previousSiteRelease: release.previousSiteRelease };
}

const concurrency = (): number => {
  try {
    return objectConcurrencyOf(undefined);
  } catch {
    return 0; // an invalid FOLIWAKE_STORE_CONCURRENCY failed the deploy's publishers already
  }
};

/** The answer's `timings` from a timing report of the deploy (fixed names and numbers only). */
export function deployTimingsOf(report: TimingReport): NonNullable<CodeDeploy['timings']> {
  const steps: Record<string, number> = {};
  const stepStore: Record<string, { requests: number; requestMs: number; bytesDown: number }> = {};
  for (const p of report.phases) {
    const name = STEPS[p.path.split('/').slice(1).join('/') as keyof typeof STEPS];
    if (!name) continue;
    steps[name] = Math.round(p.totalMs);
    const c = p.counters;
    stepStore[name] = { requests: Math.round(c['store.requests'] ?? 0), requestMs: Math.round(c['store.physical.ms'] ?? 0), bytesDown: Math.round(c['store.bytes.down'] ?? 0) };
  }
  const t = report.totals;
  const n = (key: string): number => Math.round(t[key] ?? 0);
  return {
    totalMs: Math.round(report.totalMs),
    steps,
    stepStore,
    pagesBuilt: n('pages.built'),
    store: { requests: n('store.requests'), get: n('store.requests.get'), put: n('store.requests.putcreateonly') + n('store.requests.putifmatch'), notModified: n('store.not-modified'), bytesDown: n('store.bytes.down'), bytesUp: n('store.bytes.up') },
    concurrency: concurrency(),
  };
}

// The deploy measured: its own timing recorder (always; counters only), whose summary becomes the
// answer's `timings`. Inside a caller's recorder (`--timings`) the steps are that recorder's phases instead.
async function measured(fn: () => Promise<CodeDeploy>): Promise<CodeDeploy> {
  if (timingsActive()) return phase('code.deploy', fn);
  let report: TimingReport | null = null;
  const done = await withTimings('code.deploy', fn, (r) => {
    report = r;
  });
  return report ? { ...done, timings: deployTimingsOf(report) } : done;
}

/**
 * `authorizeRelease`: throws unless the caller may release code. The mode is read ONCE, under the
 * deploy lock, and is the one this deploy acts on: an `auto` deploy is authorized for release on
 * that read, before any work, and again right before its commit. The deploy is an operation
 * (`code.deploy`, deploy-operation.ts) from before its wait for the lock to its answer.
 */
export async function deployCode(runtime: CoreRuntime, site: CoreSite, grant: Grant, input: z.output<typeof codeDeployInput>, authorizeRelease: () => Promise<void>): Promise<CodeDeploy> {
  const { stateDir, dbPath } = await credentialedSite(runtime, site.id);
  await passPublishingGateAt(dbPath, site.id);
  const scrub = scrubberFor(site.privateValues);
  return asDeployOperation(dbPath, site, grant, input, async (operation, fence) => {
    try {
      return await withFileLock(deployLockOf(stateDir), async () => {
        fence(); // still its own after the wait: recovery may have taken a deploy that stalled while it waited
        const settings = await credentialedSite(runtime, site.id);
        const answer = answerOf(input, settings.codeRelease, operation);
        if (answer.mode === 'auto') await authorizeRelease();
        // One capability grant for the deploy's publishers (capability-session.ts): probed once, revoked on invalidation.
        const done = await withCapabilitySession(() => measured(() => run(runtime, site, grant, input, answer, scrub, answer.mode === 'auto' ? authorizeRelease : async () => {}, fence)));
        await writeDeployRecord(stateDir, done).catch((error: unknown) => runtime.logDetail(`code deploy: the deploy record could not be written: ${String(error)}`));
        return done;
      }, { waitMs: LOCK_WAIT_MS, onWait: () => progressWaiting('another deploy of this site', LOCK_WAIT_MS) });
    } catch (error) {
      if (error instanceof FileLockBusy) throw refusal('DEPLOY_BUSY', 'busy', 'Another deploy of this site is running; try again when it is done.');
      throw error;
    }
  }, { steps: Object.values(STEPS) });
}

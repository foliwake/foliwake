// `sites.create`: register the site, then a long
// operation in its own state makes its storage, its checkout and release 1.
// A failed attempt undoes its own effects; the registration and the failed row
// stay, so the failure can be read and the same request can try again.
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { committedFact } from '../../operations/delivery.js';
import { refreshTimeoutMs, settleCommitted } from '../../operations/content-operation.js';
import { bundleFile, checkoutFromBundle, claimFolders, clearBundles, sweepStaging, entryHash, hasLive, keepBundle, readCreation, sha256, takeBucket, undoCreation, writeCreation } from '../../operations/site-creation.js';
import type { PublishResult } from '../../publish/index.js';
import { withSiteCheckout } from '../code/checkout.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { normalizeRepository, refuseSecretPart } from '../../sites/repository.js';
import { ProvisioningError } from '../../sites/provisioning.js';
import { CoreFailure, refusal, toCoreFailure } from '../errors.js';
import { type Grant, requireGrant, requireOrgAccess } from '../grants.js';
import { isAbandoned } from '../operations/claims.js';
import { executorOf } from '../operations/executor-of.js';
import { recoverSite } from '../operations/recover.js';
import { openOperationTable } from '../operations/table.js';
import { type Handler, type Work, type WorkContext, requestHash } from '../operations/executor.js';
import { engineError } from '../operations/engine-errors.js';
import type { Operation, Step } from '../operations/schemas.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { type Scrub, scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { CREATE_STEPS, type SiteCreateInput, type SiteCreateResult, type SiteCreateWork, siteCreateWork } from './create-schema.js';
import type { CredentialedSite } from '../../sites/config.js';
import { credentialedSite } from './settings.js';

/** Checks, registers and accepts; answers the operation. */
export async function createSite({ runtime, grant }: { runtime: CoreRuntime; grant: Grant | null }, input: SiteCreateInput): Promise<Operation> {
  const org = requireOrgAccess(grant, input.org, 'site.admin');
  const registry = runtime.siteRegistry;
  if (!registry || !(await registry.enabled())) throw new ProvisioningError('SITES_CREATE_UNAVAILABLE', 'no siteRegistry or no provisioning template');
  const repository = input.repository ?? null;
  refuseSecretPart(repository);
  if (repository !== null && normalizeRepository(repository) === null) throw refusal('REPOSITORY_INVALID', 'invalid', 'The repository is not a Git URL such as https://github.com/owner/name.');
  const bundle = input.code ? Buffer.from(input.code.bundle, 'base64') : null;
  const entry = await registry.entryFor({ site: input.site, org, repository });
  const workOf = (bundleSha256: string | null) => siteCreateWork.parse({ site: input.site, org, repository, code: input.code && bundleSha256 ? { commit: input.code.commit, bundleSha256 } : null });
  const existing = await registry.registered(input.site);
  if (existing) {
    const stateDir = (await runtime.siteSettings(input.site)).stateDir;
    // This very request again (its retry key): the operation it made, whatever its state.
    if (input.idempotencyKey !== undefined) {
      const table = await openOperationTable((await runtime.siteSettings(input.site)).dbPath);
      try {
        const earlier = table.byKey(input.site, 'create', input.idempotencyKey);
        if (earlier && earlier.requestHash !== requestHash('create', workOf(bundle && sha256(bundle)))) throw refusal('IDEMPOTENCY_CONFLICT', 'conflict', 'This idempotency key was used for another request.');
        if (earlier) return earlier.row.operation;
      } finally {
        table.close();
      }
    }
    // The same entry, made by an earlier create that did not finish (failed, crashed and recovered, or
    // stopped before its operation was accepted): that one goes on. Never a site with a live release.
    // Finished means a live release, or a create operation that succeeded; `creation.json`'s own state is
    // only a note (the work writes it before the executor stores its outcome, and a crash can fall between).
    const creation = isDeepStrictEqual(existing, entry) ? await readCreation(stateDir) : null;
    if (creation?.entry !== entryHash(entry) || (await createSucceeded(runtime, input.site)) || (await hasLive(await credentialedSite(runtime, input.site)))) throw new ProvisioningError('SITE_EXISTS', `site ${input.site} is registered`);
  } else {
    await registry.register(entry, (folders) => claimFolders(folders, entryHash(entry)), requireGrant(grant).principal);
  }
  const site = (await runtime.sites()).find((candidate) => candidate.id === input.site);
  if (!site) throw new Error(`site ${input.site} was registered but is not listed`);
  const settings = await runtime.siteSettings(site.id);
  // One attempt at a time: the check for an unfinished create and the acceptance of this one under one lock.
  return withFileLock(path.join(settings.stateDir, 'creation.lock'), async () => {
    await settleStoppedCreation(runtime, site, settings.dbPath);
    const table = await openOperationTable(settings.dbPath);
    try {
      if (table.unfinished(site.id).some((row) => row.operation.kind === 'create')) throw new ProvisioningError('SITE_CREATION_BUSY', `a create of ${site.id} has not finished`);
      // Again under the lock: a create that finished meanwhile takes the id for good.
      if (existing && (table.hasFinished(site.id, 'create', 'succeeded') || (await hasLive(await credentialedSite(runtime, site.id))))) throw new ProvisioningError('SITE_EXISTS', `site ${site.id} is registered`);
    } finally {
      table.close();
    }
    await clearBundles(settings.stateDir);
    const work = workOf(bundle && (await keepBundle(settings.stateDir, bundle)));
    return executorOf(runtime).submit({ runtime, grant: requireGrant(grant), site, kind: 'create', input: work, idempotencyKey: input.idempotencyKey ?? null });
  }).catch((error: unknown) => {
    throw error instanceof FileLockBusy ? new ProvisioningError('SITE_CREATION_BUSY', 'creation lock busy') : error;
  });
}

/**
 * A creation whose process is gone (a killed or restarted server) would keep the site busy until somebody ran
 * recovery by hand. Recovery settles it here, so that the same request goes on. One that still runs is left alone.
 */
async function settleStoppedCreation(runtime: CoreRuntime, site: CoreSite, dbPath: string): Promise<void> {
  const table = await openOperationTable(dbPath);
  let stopped: boolean;
  try {
    const creations = table.unfinished(site.id).filter((row) => row.operation.kind === 'create');
    stopped = creations.some((row) => isAbandoned(row, Date.now()));
  } finally {
    table.close();
  }
  if (stopped) await recoverSite(runtime, site, { waitMs: null });
}

async function createSucceeded(runtime: CoreRuntime, siteId: string): Promise<boolean> {
  const table = await openOperationTable((await runtime.siteSettings(siteId)).dbPath);
  try {
    return table.hasFinished(siteId, 'create', 'succeeded');
  } finally {
    table.close();
  }
}

function stepsOf(done: number, current: 'running' | 'failed' | null, skipped: ReadonlySet<string>): Step[] {
  return CREATE_STEPS.map((name, i) => ({ name, state: skipped.has(name) ? 'skipped' : i < done ? 'succeeded' : i === done && current ? current : 'pending' }));
}

/** The work of `sites.create`, once the site is registered; alone with the checkout it makes. */
export const createHandler: Handler = async (work) => {
  const site = await credentialedSite(work.runtime, work.site.id);
  return withSiteCheckout(work.runtime, site, () => createAlone(work, site));
};

async function createAlone(work: WorkContext, site: CredentialedSite): Promise<Work> {
  const input = siteCreateWork.parse(work.input);
  const registry = work.runtime.siteRegistry;
  const entry = registry ? await registry.registered(site.id) : null;
  const scrub = scrubberFor(work.site.privateValues);
  const skipped = new Set<string>(input.code ? [] : ['checkout', 'release-1']);
  await writeCreation(site.stateDir, { entry: entryHash(entry), state: 'running', operation: work.operation.id });
  try {
    return await createWork(work, input, site, entryHash(entry), skipped, scrub);
  } finally {
    await clearBundles(site.stateDir).catch(() => {}); // the bundle is no use once this attempt ended
  }
}

async function createWork(work: WorkContext, input: SiteCreateWork, site: CredentialedSite, entry: string, skipped: ReadonlySet<string>, scrub: Scrub): Promise<Work> {
  const registry = work.runtime.siteRegistry;
  await sweepStaging(site.codeRoot); // every attempt, with code or without: an earlier one may have died staging
  let step = 0;
  let bucketCreated = false;
  let checkoutMade = false;
  let linked = false;
  const fail = async (failure: CoreFailure) => {
    work.steps(stepsOf(step, 'failed', skipped));
    // What the undo removed is no longer noted: a later attempt removes only a bucket made since.
    if (!linked) bucketCreated = await undoCreation(site, { bucketCreated, checkoutMade });
    await writeCreation(site.stateDir, { entry, state: 'failed', operation: work.operation.id, bucketCreated });
    return failure;
  };
  const addresses = { live: site.liveUrl, preview: site.previewUrl, branchPattern: site.addresses.branchUrlPattern ?? null };
  try {
    work.stage('storage');
    work.steps(stepsOf(step, 'running', skipped));
    // An earlier attempt that made the bucket and stopped: this one owns it as well, while it is still its own.
    const noted = (await readCreation(site.stateDir))?.bucketCreated === true;
    const create = (await registry?.createsBuckets()) ?? false;
    bucketCreated = await takeBucket(site, { create, bind: input.code !== null, noted });
    await writeCreation(site.stateDir, { entry, state: 'running', operation: work.operation.id, bucketCreated });
    step = 1;
    if (!input.code) {
      await writeCreation(site.stateDir, { entry, state: 'done', operation: work.operation.id });
      work.steps(stepsOf(3, null, skipped));
      const result: SiteCreateResult = { site: site.id, org: input.org, addresses, releaseOne: { state: 'waiting' }, bucketCreated };
      return { outcome: { state: 'succeeded', result, delivery: { state: 'not_required' } } };
    }
    work.stage('checkout');
    work.steps(stepsOf(step, 'running', skipped));
    checkoutMade = await checkoutFromBundle({ codeRoot: site.codeRoot, bundle: bundleFile(site.stateDir, input.code.bundleSha256), commit: input.code.commit, repository: input.repository });
    step = 2;
    work.stage('release-1');
    work.steps(stepsOf(step, 'running', skipped));
    const publisher = await work.runtime.openPublisher(site.id, {
      initialize: true,
      checkout: site,
      linkIntent: (db, intent) => {
        work.linkIntent(db, intent.operation_id);
        linked = true;
      },
    });
    let kept = false;
    try {
      const engine: PublishResult = await publisher.init({ rev: input.code.commit, requestedBy: work.principal });
      const fact = committedFact(engine);
      if (fact === 'not_committed' || fact === 'commit_unknown') {
        if (fact === 'commit_unknown') return { outcome: { state: 'unknown', error: { code: 'COMMIT_UNKNOWN', category: 'unavailable', retryable: true, message: 'Whether release 1 committed is not known yet; run recovery.' } } };
        linked = false; // the publisher says nothing was committed: this attempt's effects can go
        const reason = messageScrub(scrub)(engine.message ?? 'Release 1 was not made.');
        const error = engineError(engine.code ?? 'PUBLISH_FAILED', reason);
        await fail(new CoreFailure(error));
        return { outcome: { state: 'failed', error } };
      }
      step = 3;
      work.steps(stepsOf(step, null, skipped));
      await writeCreation(site.stateDir, { entry, state: 'done', operation: work.operation.id });
      const result: SiteCreateResult = { site: site.id, org: input.org, addresses, releaseOne: { state: 'done', siteRelease: String(engine.siteRelease), codeRelease: String(engine.codeRelease), commit: input.code.commit }, bucketCreated };
      if (fact !== 'refresh_pending') return { outcome: { state: 'succeeded', result, delivery: { state: fact === 'refresh_acknowledged' ? 'done' : 'not_required' } } };
      kept = true;
      return {
        outcome: { state: 'succeeded', result, delivery: { state: 'pending' } },
        deliver: async (signal) => {
          const { refresh } = await settleCommitted(publisher, engine, refreshTimeoutMs(work.settings), signal);
          if (refresh.state === 'done') return { state: 'done' };
          return { state: 'pending', reason: messageScrub(scrub)(refresh.reason ?? 'not finished') };
        },
        close: () => publisher.close(),
      };
    } finally {
      if (!kept) publisher.close();
    }
  } catch (error) {
    throw await fail(toCoreFailure(error));
  }
}

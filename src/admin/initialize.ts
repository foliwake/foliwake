// `POST /api/sites/:id/initialize` (admin setup, "Prepare storage"): the same
// initialization as `foliwake init --site <id>` (src/operations/site-content.ts
// openSitePublisher + publisher.init), with two differences that are owner
// defaults for the dashboard:
//
// - the bucket is NEVER created: a missing bucket is a clear error and
//   nothing is written anywhere (ensureBucket with create: false);
// - no output and no cache wait: the result is returned as JSON.
//
// The engine path is reused, not reimplemented: createSiteContext(),
// checkBinding({ intent: 'init' }) (repository verification, foreign-bucket,
// unadopted-bucket and unbound-state refusals, then the bindings), the store
// capability probe, and publisher.init() (initial live ref with zero pages,
// the captured code release). A site that is already initialized is reported
// as such (200) without writing anything; a bucket that holds another site or
// an unadopted published site is refused with the binding code, never adopted.
import { cachePurger } from '../cdn/purger.js';
import { withSiteCheckout } from '../core/code/checkout.js';
import { CoreFailure } from '../core/errors.js';
import { approveForNewSite } from '../operations/detail-removal/new-site.js';
import { PublishError } from '../publish/errors.js';
import { SiteBindingError, describeBinding } from '../sites/binding.js';
import { type Site, assertCredentials, ConfigError, loadProjectConfig } from '../sites/config.js';
import { createSiteContext } from '../sites/context.js';
import { RepositoryError } from '../sites/repository.js';
import { StoreError, checkStoreCapabilities, openStore, ensureBucket, invalidateStoreCapabilities } from '../store/index.js';
import { StateLockedError } from '../shared/state-lock.js';
import { ApiError } from './errors.js';
import { messageText } from './message-text.js';

export interface InitializeResult {
  state: 'initialized' | 'already-initialized';
  site: string;
  /** Live generation after initialization (1 for a fresh site); null when unknown. */
  generation: number | null;
  siteRelease: string | null;
  codeRelease: string | null;
  sourceRevision: string | null;
  /** Live pages: always 0 for initialization (nothing is published). */
  livePages: 0;
  message: string;
}

const LIVE_REF = 'refs/live.json';

function failure(error: unknown, site: Site): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof StoreError) {
    if (error.kind === 'missing_bucket') {
      return new ApiError(422, 'STORAGE_BUCKET_MISSING', `The bucket "${site.store?.bucket}" does not exist at ${site.store?.endpoint}. The dashboard never creates buckets: create it with your storage provider (or the CLI), then try again. Nothing was written.`);
    }
    return new ApiError(503, 'STORAGE_UNAVAILABLE', `The bucket could not be used (${error.kind}). Nothing public changed; details are in the admin process output.`);
  }
  if (error instanceof SiteBindingError) return new ApiError(409, error.code, messageText(error.message, site));
  if (error instanceof RepositoryError) return new ApiError(422, error.code, messageText(error.message, site));
  if (error instanceof StateLockedError) return new ApiError(409, error.code, messageText(error.message, site));
  if (error instanceof CoreFailure) return new ApiError(409, error.coreError.code, error.coreError.message);
  if (error instanceof PublishError) return new ApiError(422, error.code, messageText(error.message, site));
  if (error instanceof ConfigError) return new ApiError(422, 'CREDENTIALS_MISSING', `Storage credential variable(s) ${site.missingCredentials.join(', ')} are not set for the admin process. Nothing was written.`);
  return new ApiError(500, 'INITIALIZE_FAILED', 'Preparing storage failed unexpectedly; details are in the admin process output. Nothing was published.');
}

/** Initializes one configured site in its EXISTING bucket (see the module comment), alone with its checkout. */
export async function initializeSite(site: Site, options: { requestedBy?: string } = {}): Promise<InitializeResult> {
  try {
    const freshSiteSettings = async (id: string) => {
      const project = await loadProjectConfig({ file: site.configFile }).catch(() => null);
      return project?.sites.get(id) ?? null;
    };
    return await withSiteCheckout({ freshSiteSettings }, site, () => initializeAlone(site, options));
  } catch (error) {
    throw error instanceof ApiError ? error : failure(error, site);
  }
}

async function initializeAlone(
  site: Site,
  { requestedBy = 'admin' }: { requestedBy?: string },
): Promise<InitializeResult> {
  try {
    assertCredentials({ file: site.configFile }, site);
    // Read-only first: missing bucket, already initialized, or a bucket that is not ours to initialize.
    const probe = openStore(site.store);
    await ensureBucket(probe, { create: false });
    const live = await probe.get(LIVE_REF);
    if (live.status === 'ok') {
      const binding = await describeBinding({ store: probe, site });
      if (binding.ok) {
        return { state: 'already-initialized', site: site.id, generation: null, siteRelease: null, codeRelease: null, sourceRevision: null, livePages: 0, message: `Site "${site.id}" is already initialized in this bucket. Nothing was written.` };
      }
      // A published site that is not bound to this site (foreign or never adopted): never adopted here.
      throw new SiteBindingError(binding.problem?.code ?? 'SITE_BINDING_CONFLICT', binding.problem?.message ?? 'The bucket already holds a published site that is not bound to this site. Nothing was changed.');
    }
    // The CLI init path (commands.ts openSitePublisher with intent 'init'), but with create: false.
    const ctx = await createSiteContext(site, { purger: await cachePurger(site), create: false });
    try {
      approveForNewSite(site, await ctx.checkBinding({ intent: 'init' }));
      const capabilities = await checkStoreCapabilities(ctx.store);
      if (!capabilities.ok) {
        // Contract §9 (W1): a failed explicit probe invalidates a cached success of this configuration.
        invalidateStoreCapabilities(probe);
        throw new ApiError(422, 'STORAGE_UNSUPPORTED', `The bucket does not support safe publication: ${capabilities.failures.join('; ')}`);
      }
      const publisher = await ctx.openPublisher({ requireBinding: true });
      const result = await publisher.init({ requestedBy });
      if (result.code === 'PUBLISH_ALREADY_INITIALIZED') {
        return { state: 'already-initialized', site: site.id, generation: null, siteRelease: null, codeRelease: null, sourceRevision: null, livePages: 0, message: `Site "${site.id}" is already initialized. Nothing was written.` };
      }
      if (!['committed', 'done'].includes(result.state)) {
        const problem = messageText(result.message ?? `Initialization ended in state ${result.state}.`, site);
        throw new ApiError(422, result.code ?? 'INITIALIZE_FAILED', problem);
      }
      return {
        state: 'initialized',
        site: site.id,
        generation: result.generation ?? null,
        siteRelease: result.siteRelease ?? null,
        codeRelease: result.codeRelease ?? null,
        sourceRevision: result.sourceRevision ?? null,
        livePages: 0,
        message: 'Storage prepared: the site is bound to its bucket and state folder, and live exists with zero pages. Nothing was published.',
      };
    } finally {
      ctx.close();
    }
  } catch (error) {
    const mapped = failure(error, site);
    if (mapped.status === 500) console.error(`foliwake admin: initialize ${site.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    throw mapped;
  }
}

/** One initialization per site at a time in this process; a concurrent request gets the same outcome. */
export class Initializations {
  readonly #running = new Map<string, Promise<InitializeResult>>();

  run(site: Site): Promise<InitializeResult> {
    const existing = this.#running.get(site.id);
    if (existing) return existing;
    const promise = initializeSite(site).finally(() => this.#running.delete(site.id));
    this.#running.set(site.id, promise);
    return promise;
  }

  running(siteId: string): boolean {
    return this.#running.has(siteId);
  }
}

// The admin's side of the code rollout through preview:
// "New code: commit …, preview ready", the pages it changes, Release and Roll back. Everything goes
// through core with the admin's grant; Release and Roll back run one at a time per site in this
// process and are polled, like the other admin jobs.
import { type CoreCaller, type CoreRuntime, type Grant, type OperationResult, createCaller, finishedResult, toCoreFailure } from '../core/index.js';
import { keptCheckoutOf } from '../core/runtime.js';
import { coreSiteOf, openStatusReaderOf } from '../operations/core-sites.js';
import { type CredentialedSite, type Site, assertCredentials } from '../sites/config.js';
import { ApiError } from './errors.js';
import { withLeftOutWarnings } from './language-lines.js';
import { detailLog } from '../observability/logging.js';
import { samePageInputs } from '../bindings/review.js';
import { channel } from './release.js';
import { releaseCode } from './live-code.js';
import type { Store } from '../store/types.js';
import { adminSiteEntries } from './site-entries.js';
import { storagePorts } from '../operations/storage-ports.js';
import { livePagesOf } from '../operations/live-pages.js';


type Kind = 'release' | 'rollback';

interface Run {
  kind: Kind;
  startedAt: string;
  finishedAt?: string;
  result?: OperationResult;
  error?: { code: string; message: string };
}

const SITE_RELEASE = /^sr_[0-9a-f]{32}$/;
/** How long the admin follows a roll back; its refresh ends on its own well before (settle delay + 30 s). */
const FOLLOW_MS = 30 * 60 * 1000;
const CODE_RELEASE = /^cd_[0-9a-f]{64}$/;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** What the admin's runtime knows besides its sites. */
export interface AdminRuntimeOptions {
  configFile?: string;
  /** The installation's storage on its own disk (`file:` endpoint; the one-port server's data folder), if any. */
  localStorageRoot?: string | null | undefined;
}

/**
 * The admin's runtime for core: the sites of its configuration, opened on demand. With `configFile`,
 * a site kept in the site database is read and written there (siteEntries), one in the file there.
 * `siteSettings` answers a site whose key variables are not set too (as the CLI's runtime does): what uses
 * its storage checks them (credentialedSite), and the storage summary and checks say which one is missing.
 */
export function adminRuntime(sites: () => Promise<Site[]>, options: AdminRuntimeOptions = {}): CoreRuntime {
  // The admin server always logs core's detail (internal errors) to its own stderr; it is never exported.
  const logDetail = detailLog(true);
  const listed = async (siteId: string): Promise<Site> => {
    const site = (await sites()).find((candidate) => candidate.id === siteId);
    if (!site) throw new Error(`site ${siteId} was not listed by this runtime`);
    return site;
  };
  const find = async (siteId: string): Promise<CredentialedSite> => {
    const site = await listed(siteId);
    assertCredentials({ file: site.configFile }, site);
    return site;
  };
  const fileOf = async (siteId: string): Promise<string> => (await listed(siteId)).configFile;
  const entries = async () => (await import('../operations/site-entry-file.js')).fileSiteEntries(fileOf);
  return {
    contentFolder: null,
    ...(options.configFile ? { siteEntries: adminSiteEntries(options.configFile) } : {}),
    ...storagePorts(fileOf, listed, options.localStorageRoot ?? null),
    siteEntryFile: {
      read: async (siteId) => (await entries()).read(siteId),
      write: async (siteId, entry, options) => (await entries()).write(siteId, entry, options),
    },
    logDetail: (detail) => logDetail(`[admin] ${detail}`),
    sites: async () => (await sites()).map((site) => coreSiteOf(site, null)),
    siteSettings: listed,
    openStatusReader: async (siteId) => openStatusReaderOf(await find(siteId)),
    // Same as the CLI runtime (src/cli/core-runtime.ts): the admin's sites, opened on demand.
    async openPublisher(siteId, { linkIntent, onProgress, checkout }) {
      const config = { ...(await find(siteId)), ...keptCheckoutOf(checkout) };
      const { openSitePublisher } = await import('../operations/site-content.js');
      const { publisher } = await openSitePublisher({ contentRoot: config.contentRoot, sourceRoots: null, config, onProgress, intent: 'use', linkIntent: linkIntent ?? null });
      return publisher;
    },
    // Previews on live code, in place of the preview the caller saw. Nothing that can change live: the dashboard
    // publishes with its own jobs (./operations.ts), and pushed code can make a site's first live release.
    contentKinds: ['preview'],
    async runContent(siteId, request) {
      const { runContentOperation } = await import('../operations/content-operation.js');
      return runContentOperation(await find(siteId), request);
    },
    // The admin reads its configuration file for every request: what it lists now is current.
    async freshSiteSettings(siteId) {
      try {
        return (await sites()).find((candidate) => candidate.id === siteId) ?? null;
      } catch {
        return null;
      }
    },
    async openBranches(siteId) {
      const { openSiteContext } = await import('../operations/site-content.js');
      const ctx = await openSiteContext(await find(siteId));
      try {
        const branches = await ctx.openBranches({ requireBinding: true });
        return { recover: () => branches.recover(), resolve: (branch) => branches.resolve(branch), close: () => { branches.close(); ctx.close(); } };
      } catch (error) {
        ctx.close();
        throw error;
      }
    },
  };
}

// What the pending preview changes besides the code: pages whose text, collection data or pictures differ from live go live
// with the release (the rebuild reads the current sources), new ones join, missing ones leave.
async function pagesOf(site: Site) {
  assertCredentials({ file: site.configFile }, site);
  const { openStore } = await import('../store/index.js');
  const store = openStore(site.store);
  const [live, preview] = await Promise.all([channel(store, 'live'), channel(store, 'preview')]);
  if (!live || !preview) return null;
  const changed: string[] = [];
  const added: string[] = [];
  // Soft checks: pages showing a block the code cannot build; Release refuses them.
  const withProblems: { page: string; problems: string[] }[] = [];
  for (const [pageId, { entry }] of preview.entries) {
    const problems = (entry.metadata as { problems?: unknown } | null)?.problems;
    if (Array.isArray(problems) && problems.length > 0) withProblems.push({ page: pageId, problems: problems.map(String) });
    const before = live.entries.get(pageId);
    if (!before) added.push(pageId);
    else if (!samePageInputs(before.entry, entry)) changed.push(pageId);
  }
  const leaving = [...live.entries.keys()].filter((pageId) => !preview.entries.has(pageId));
  // The releases this summary was read from: Release is accepted only for exactly these.
  return { previewRelease: preview.release, liveRelease: live.release, total: preview.entries.size, changedSinceLive: changed.sort(), newOnSite: added.sort(), leaving: leaving.sort(), withProblems: withProblems.sort((a, b) => a.page.localeCompare(b.page)) };
}

async function storeOf(site: Site): Promise<Store | null> {
  try {
    assertCredentials({ file: site.configFile }, site);
    const { openStore } = await import('../store/index.js');
    return openStore(site.store);
  } catch {
    return null;
  }
}

// The branch previews the engine knows (core branches.list, read-only), newest first; retired ones left out.
async function branchesOf(core: CoreCaller, siteId: string) {
  try {
    const rows = await core.branches.list({ site: siteId });
    return {
      available: true as const,
      items: rows
        .filter((row) => row.retired === null)
        .sort((a, b) => b.committedAt.localeCompare(a.committedAt))
        .map((row) => ({ branch: row.branch, isDefault: row.isDefault, codeRelease: row.codeRelease, sourceRevision: row.sourceRevision, updatedAt: row.committedAt, url: row.readableUrl ?? row.siteBranchUrl ?? row.previewUrl })),
    };
  } catch (error) {
    return { available: false as const, reason: toCoreFailure(error).coreError.message };
  }
}

type ViewStatus = Awaited<ReturnType<CoreCaller['sites']['status']>>;

// What the view reads after status, all at once: the commit live's code came from (also under content
// publications), how many pages it has, where one step back goes when that is other code, and what the pending release
// changes besides the code.
async function statusReads(site: Site, status: ViewStatus) {
  const store = await storeOf(site);
  const { rollbackTo, pending } = status.codeRollout;
  const [liveCode, livePages, before, pages] = await Promise.all([
    status.live && store ? releaseCode(store, status.live.site_release) : null,
    status.live && store ? livePagesOf(site.storageTarget, store, status.live.site_release) : null,
    rollbackTo && store ? releaseCode(store, rollbackTo) : null,
    pending ? pagesOf(site).catch(() => null) : null,
  ]);
  const isOther = before !== null && store !== null && before.codeRelease !== status.live?.code_release;
  const beforePages = isOther ? await livePagesOf(site.storageTarget, store, before.siteRelease) : null;
  const back = isOther ? { ...before, pages: beforePages?.count ?? null } : null;
  return { liveCode, livePages, back, pages };
}

function releaseInput(siteId: string, body: unknown) {
  const expect = isObject(body) && isObject(body.expect) ? body.expect : null;
  const valid = expect && typeof expect.preview === 'string' && SITE_RELEASE.test(expect.preview) && typeof expect.code === 'string' && CODE_RELEASE.test(expect.code) && typeof expect.live === 'string' && SITE_RELEASE.test(expect.live);
  if (!valid) throw new ApiError(400, 'BAD_REQUEST', '`expect` must be { preview: sr_…, code: cd_…, live: sr_… }: the preview, its code and the live release of the summary you reviewed.');
  return { site: siteId, expect: { preview: expect.preview as string, code: expect.code as string }, live: expect.live as string };
}

// Release discloses what goes live with the code (pages whose text changed since live): it is
// accepted only when that summary can be read now, for the very preview and live releases reviewed.
async function reviewedRelease(site: Site, body: unknown) {
  const { live, ...input } = releaseInput(site.id, body);
  const summary = await pagesOf(site).catch(() => null);
  if (!summary) throw new ApiError(409, 'SUMMARY_UNAVAILABLE', 'What this release changes could not be read, so it cannot be released now. Reload and try again.');
  if (summary.previewRelease !== input.expect.preview || summary.liveRelease !== live) {
    throw new ApiError(409, 'REVIEW_CHANGED', 'The preview or live changed since you reviewed this release. Reload, review what it changes, then release.');
  }
  return input;
}

function rollbackInput(siteId: string, body: unknown) {
  const to = isObject(body) ? body.to : null;
  const live = isObject(body) && isObject(body.expect) ? body.expect.live : null;
  if (typeof to !== 'string' || !SITE_RELEASE.test(to) || typeof live !== 'string' || !SITE_RELEASE.test(live)) {
    throw new ApiError(400, 'BAD_REQUEST', '`to` and `expect.live` must be site release IDs (sr_…): where to go and the live release you saw.');
  }
  return { site: siteId, to, expect: { live } };
}

export class CodeRollout {
  readonly #runs = new Map<string, Run>();

  /** `callerOf`: how a request gets its core caller (tests give one that answers what they need). */
  constructor(
    private readonly runtime: CoreRuntime,
    private readonly callerOf: typeof createCaller = createCaller,
  ) {}

  /** `grant`: the signed-in account's; it is the actor of the operations it starts. */
  async api({ method, rest, site, grant }: { method: string; rest: string; site: Site; grant: Grant }, body: unknown): Promise<[number, unknown]> {
    const core = this.callerOf(this.runtime, { grant });
    if (rest === '/code-rollout' && method === 'GET') return [200, await this.#view(core, site)];
    // Read apart from the view (up to three store reads per branch), so the stations never wait for them.
    if (rest === '/code-rollout/branches' && method === 'GET') return [200, await branchesOf(core, site.id)];
    if (rest === '/code-rollout/release' && method === 'POST') {
      this.#refuseBusy(site.id);
      const input = await reviewedRelease(site, body);
      return [202, this.#start(site.id, 'release', () => core.migration.commit(input))];
    }
    if (rest === '/code-rollout/rollback' && method === 'POST') {
      const input = rollbackInput(site.id, body);
      return [202, this.#start(site.id, 'rollback', async () => {
        // A long operation: accepted at once, then followed to the end of its own (bounded) cache refresh.
        const accepted = await core.channels.rollback(input);
        return finishedResult(await core.operations.wait({ site: site.id, id: accepted.id, until: 'delivery', timeoutMs: FOLLOW_MS }));
      })];
    }
    throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
  }

  // Like `/status`: a site whose state cannot be read answers why, not an error.
  // The run is read FIRST, as a copy: a run shown as finished then always comes with live and
  // preview read after it finished (reading it last could pair a finished run with older state).
  // Branch previews are not part of it: `/code-rollout/branches` reads them.
  async #view(core: CoreCaller, site: Site) {
    const current = this.#runs.get(site.id);
    const run = current ? { ...current } : null;
    let status;
    try {
      // The view shows no operation list: core reads only the one `codeRollout` needs.
      status = await core.sites.status({ site: site.id, operations: 'none' });
    } catch (error) {
      const { coreError } = toCoreFailure(error);
      return { available: false, code: coreError.code, reason: coreError.message, run };
    }
    const { liveCode, livePages, back, pages } = await statusReads(site, status);
    const { pending } = status.codeRollout;
    const version = status.previewVersion;
    return {
      available: true,
      live: status.live && {
        siteRelease: status.live.site_release,
        codeRelease: status.live.code_release,
        sourceRevision: status.live.source_revision ?? liveCode?.sourceRevision ?? null,
        committedAt: status.live.committed_at,
        kind: status.live.operation_kind,
        generation: status.live.generation,
        /** Pages of their own (null: not known); with none, every address answers «not found». */
        pages: livePages?.count ?? null,
        sitemap: status.live.sitemap,
      },
      ...status.codeRollout,
      notes: status.notes,
      rollbackTarget: back,
      /** The preview that this was read with (null: none), to notice a later one. */
      preview: version?.site_release ?? null,
      // The content preview: on other code than live (not new code waiting: that is `pending`).
      previewOnOtherCode: Boolean(version && !pending && version.live_code_release && version.code_release !== version.live_code_release),
      pages,
      run,
    };
  }

  #refuseBusy(siteId: string): void {
    const current = this.#runs.get(siteId);
    if (current && !current.finishedAt) throw new ApiError(409, 'BUSY', `A ${current.kind} of this site is running since ${current.startedAt}; wait for it.`);
  }

  #start(siteId: string, kind: Kind, work: () => Promise<OperationResult>): Run {
    this.#refuseBusy(siteId);
    // The input is checked before the job starts, so a malformed request answers 400 here.
    const call = work();
    const run: Run = { kind, startedAt: new Date().toISOString() };
    this.#runs.set(siteId, run);
    call.then(
      (result) => Object.assign(run, { result: withLeftOutWarnings(result), finishedAt: new Date().toISOString() }),
      (error: unknown) => {
        const { coreError } = toCoreFailure(error);
        Object.assign(run, { error: { code: coreError.code, message: coreError.message }, finishedAt: new Date().toISOString() });
      },
    );
    return run;
  }
}

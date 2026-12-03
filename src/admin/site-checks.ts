// The explicit checks of one site (`POST /api/sites/:id/checks/<kind>`): each bounded by the admin's
// check timeout, labelled with the configuration revision it tested, and shared by identical
// concurrent requests (src/admin/checks.ts).
//
// `cdn-cloudflare` reads the token and the zone through the Cloudflare API (src/cdn/cloudflare-check.ts)
// and never purges. A result is reused for COOLDOWN_MS so repeated clicks do not spend the token's
// API rate limit.
import type { Site } from '../sites/config.js';
import { type CloudflareCheckOptions, checkCloudflare, cloudflareSettingsOf } from '../cdn/cloudflare-check.js';
import { ApiError } from './errors.js';
import {
  type CheckKind,
  type CheckResult,
  Coalescer,
  checkRepository,
  checkStorageAccess,
  checkStorageWrite,
  withTimeout,
} from './checks.js';

export const CLOUDFLARE_CHECK_COOLDOWN_MS = 10_000;
// Extra time `withTimeout` allows past the check's own deadline before it gives up on the check.
const DEADLINE_GRACE_MS = 500;

type ResolvedSite = { state: { snapshot: { revision: string | null } }; site: Site };

export interface SiteCheckRunnerOptions {
  configFile: string;
  checkTimeoutMs: number;
  resolvedSite: (siteId: string) => Promise<ResolvedSite>;
  /** Tests: a fake Cloudflare API. */
  fetch?: typeof fetch;
  now?: () => number;
}

function cloudflareOptions(timeoutMs: number, fetchImpl: typeof fetch | undefined): CloudflareCheckOptions {
  return {
    signal: AbortSignal.timeout(timeoutMs),
    // Each of the two requests gets half of the deadline (at least one second).
    timeoutMs: Math.max(1000, Math.floor(timeoutMs / 2)),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  };
}

async function cloudflareCheck(
  site: Site,
  revision: string | null,
  timeoutMs: number,
  fetchImpl: typeof fetch | undefined,
): Promise<CheckResult> {
  const settings = cloudflareSettingsOf(site.cache);
  if (!settings) {
    const message = `Site "${site.id}" purges no Cloudflare cache: there is nothing to check.`;
    throw new ApiError(422, 'CDN_NOT_CONFIGURED', message);
  }
  const report = await checkCloudflare(settings, cloudflareOptions(timeoutMs, fetchImpl));
  const target = report.zoneName ? `cloudflare zone ${report.zoneName}` : `cloudflare (${settings.zoneIdEnv})`;
  return {
    ok: report.ok,
    checkedAt: new Date().toISOString(),
    revision,
    target,
    message: report.message,
    items: report.items,
  };
}

/** Recent Cloudflare results by check key, reused for CLOUDFLARE_CHECK_COOLDOWN_MS. */
class RecentResults {
  private readonly results = new Map<string, { at: number; result: CheckResult }>();

  constructor(private readonly now: () => number) {}

  /** The result stored for `key` less than the cooldown ago, if any. */
  fresh(key: string): CheckResult | undefined {
    const last = this.results.get(key);
    const isFresh = last !== undefined && this.now() - last.at < CLOUDFLARE_CHECK_COOLDOWN_MS;
    return isFresh ? last.result : undefined;
  }

  /** Drops expired results, then stores this one. */
  store(key: string, result: CheckResult): void {
    for (const [k, v] of this.results) {
      if (this.now() - v.at >= CLOUDFLARE_CHECK_COOLDOWN_MS) this.results.delete(k);
    }
    this.results.set(key, { at: this.now(), result });
  }
}

export function siteCheckRunner(options: SiteCheckRunnerOptions) {
  const { configFile, checkTimeoutMs, resolvedSite, fetch: fetchImpl, now = Date.now } = options;
  const coalescer = new Coalescer();
  const recent = new RecentResults(now);
  const projectRef = { file: configFile };
  const graceMs = checkTimeoutMs + DEADLINE_GRACE_MS;

  function repositoryCheck(site: Site, revision: string | null): Promise<CheckResult> {
    // The deadline kills the git process.
    const signal = AbortSignal.timeout(checkTimeoutMs);
    return withTimeout(checkRepository(site, revision, { signal }), graceMs, revision, site.codeRoot);
  }

  function storageAccessCheck(site: Site, revision: string | null): Promise<CheckResult> {
    // The deadline aborts the check's in-flight store requests.
    const signal = AbortSignal.timeout(checkTimeoutMs);
    const check = checkStorageAccess(projectRef, site, revision, { signal });
    return withTimeout(check, graceMs, revision, site.storageTarget);
  }

  async function cooledCloudflareCheck(key: string, site: Site, revision: string | null): Promise<CheckResult> {
    const fresh = recent.fresh(key);
    if (fresh) return fresh;
    const check = cloudflareCheck(site, revision, checkTimeoutMs, fetchImpl);
    const result = await withTimeout(check, graceMs, revision, 'cloudflare');
    recent.store(key, result);
    return result;
  }

  return async function runCheck(siteId: string, kind: CheckKind): Promise<CheckResult> {
    const { state, site } = await resolvedSite(siteId);
    const revision = state.snapshot.revision;
    const key = `${siteId}\0${kind}\0${revision ?? ''}`;
    return coalescer.run(key, async () => {
      if (kind === 'repository') return repositoryCheck(site, revision);
      if (kind === 'storage-access') return storageAccessCheck(site, revision);
      if (kind === 'cdn-cloudflare') return cooledCloudflareCheck(key, site, revision);
      return checkStorageWrite(projectRef, site, revision, { timeoutMs: checkTimeoutMs });
    });
  };
}

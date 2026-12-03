// `credentials.list`: whether each credential is set and where it comes from, never its value.
// The installation sees every stored name and every name a site uses; a site admin sees only the
// names the sources of the sites they administer use.
import { serviceAccountFacts } from '../../credentials/service-account.js';
import type { CredentialProvider } from '../../credentials/provider.js';
import { requireGrant, requireSiteAccess } from '../grants.js';
import type { CoreContext } from '../trpc.js';
import type { CredentialList } from './schemas.js';
import { type CredentialUse, administeredSites, credentialUses, credentialsOfRuntime } from './uses.js';

type Entry = CredentialList['credentials'][number];

async function sitesInView(ctx: CoreContext, site: string | undefined) {
  if (site !== undefined) return [await requireSiteAccess(ctx, site, 'site.admin')];
  return administeredSites(ctx);
}

/** The service account of a set value that is a Google service-account key. */
async function serviceAccountOf(provider: CredentialProvider, name: string, site: string) {
  const value = await provider.resolve({ site, name }).catch(() => null);
  return value === null ? null : serviceAccountFacts(value);
}

async function entryOf(provider: CredentialProvider, name: string, uses: CredentialUse[]): Promise<Entry> {
  const facts = await provider.describe(name).catch(() => ({ set: false, source: null }) as const);
  const site = uses[0]?.site ?? '';
  return {
    name,
    set: facts.set,
    source: facts.source,
    updatedAt: 'updatedAt' in facts ? (facts.updatedAt ?? null) : null,
    by: 'by' in facts ? (facts.by ?? null) : null,
    usedBy: uses.map(({ site: usedSite, source, field }) => ({ site: usedSite, source, field })),
    serviceAccount: facts.set ? await serviceAccountOf(provider, name, site) : null,
  };
}

function groupByName(uses: readonly CredentialUse[], extra: readonly string[]): Map<string, CredentialUse[]> {
  const byName = new Map<string, CredentialUse[]>();
  for (const name of extra) byName.set(name, []);
  for (const use of uses) byName.set(use.name, [...(byName.get(use.name) ?? []), use]);
  return new Map([...byName].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export async function listCredentials(ctx: CoreContext, site: string | undefined): Promise<CredentialList> {
  const grant = requireGrant(ctx.grant);
  const provider = credentialsOfRuntime(ctx.runtime);
  const uses = await credentialUses(ctx.runtime, await sitesInView(ctx, site));
  const stored = grant.installation && site === undefined ? await provider.storedNames() : [];
  const entries: Entry[] = [];
  for (const [name, nameUses] of groupByName(uses, stored)) entries.push(await entryOf(provider, name, nameUses));
  return { writable: provider.writable(), credentials: entries };
}

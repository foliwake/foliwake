// The work of `sources.probe` (`foliwake source check`, the dashboard's «Check»): a candidate
// source, or a saved one, checked without writing anything. First the entry by the loader's rules;
// with a problem, nothing is contacted. Then its credentials (set or not, never a value), the
// connection, and on request the listing and the page addresses it would give. The candidate is
// never written to the configuration nor to the operations table.
import { serviceAccountFacts } from '../../credentials/service-account.js';
import type { CredentialProvider } from '../../credentials/provider.js';
import type { JsonObject } from '../../sites/store/types.js';
import { type CandidateEntry, checkCandidate, sameEntry } from '../../sources/candidate.js';
import type { SourceConfig } from '../../sources/config.js';
import { type PluginRegistry, loadRegistry } from '../../sources/registry.js';
import { findSource } from '../../sources/snapshots.js';
import { credentialsOfRuntime } from '../credentials/uses.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { fieldScrubberFor, scrubberFor } from '../scrub.js';
import { refuseOrganisationOverreach } from '../sites/tenant-rules.js';
import { layoutOf, overlapsWith, suggestedOwns } from './probe-layout.js';
import { type ProbeJob, type UpstreamSeams, probeConnection, probeListing } from './probe-run.js';
import type { ProbeAnswer, ProbeInput } from './probe-schema.js';
import { type SiteEntryAt, readSiteEntry } from './site-entry.js';

const DEFAULT_LISTING_MAX = 500;

async function credentialOf(provider: CredentialProvider, site: string, field: string, name: string) {
  const value = await provider.resolve({ site, name }).catch(() => null);
  return { field, name, set: value !== null, serviceAccount: value === null ? null : serviceAccountFacts(value) };
}

async function credentialsOfSource(provider: CredentialProvider, site: string, source: SourceConfig) {
  const entries = Object.entries(source.credentials);
  return Promise.all(entries.map(([field, name]) => credentialOf(provider, site, field, name)));
}

type Fields = Record<string, string>;

function refused(site: string, revision: string | null, entry: CandidateEntry, fields: Fields): ProbeAnswer {
  const empty = { connection: null, listing: null, layout: null, credentials: [] };
  const suggestions = { owns: [], overlaps: [] };
  const id = String(entry.id);
  return {
    site,
    revision,
    source: id,
    plugin: String(entry.plugin),
    fields,
    ...empty,
    suggestions,
    checkedAt: new Date().toISOString(),
  };
}

type Connection = NonNullable<ProbeAnswer['connection']>;
type Credential = ProbeAnswer['credentials'][number];

const NOT_SHARED = /not shared|access denied/;

/** A refusal of access names the service account the folder must be shared with. */
function withShareHint(connection: Connection, credentials: readonly Credential[]): Connection {
  const email = credentials.find((c) => c.serviceAccount !== null)?.serviceAccount?.clientEmail;
  if (email === undefined || connection.ok) return connection;
  const hint = `Share it with ${email} as Viewer, then check again.`;
  const problems = connection.problems.map((p) =>
    NOT_SHARED.test(p.message) ? { ...p, fix: `${p.fix ?? ''} ${hint}`.trim() } : p,
  );
  return { ...connection, problems };
}

/** The listing, the layout of its documents and the owned paths that would cover them. */
async function listingPart(job: ProbeJob, max: number) {
  const listing = await probeListing(job, max);
  const documents = listing.items.flatMap((item) => (item.document === null ? [] : [item.document]));
  const layout = listing.ok ? layoutOf(job.source.mappings ?? [], documents, job.source.id) : null;
  const pagePaths = layout?.rows.flatMap((row) => (row.pagePath === null ? [] : [row.pagePath])) ?? [];
  const owns = suggestedOwns(pagePaths);
  const others = job.site.sources.filter((other) => other.id !== job.source.id);
  return { listing, layout, suggestions: { owns, overlaps: overlapsWith(others, owns) } };
}

/** The site's settings as written, when this server can change them (else null: probe still works). */
async function entryAt(runtime: CoreRuntime, siteId: string): Promise<SiteEntryAt | null> {
  return readSiteEntry(runtime, siteId).catch(() => null);
}

/** A candidate equal to a saved entry is that saved source (a repeated `source add`). */
function savedAlready(at: SiteEntryAt | null, entry: CandidateEntry | undefined): string | undefined {
  const sources = Array.isArray(at?.entry.sources) ? at.entry.sources : [];
  return entry && sources.some((source) => sameEntry(source, entry)) ? String(entry.id) : undefined;
}

/**
 * An organisation admin's candidate as if it were added: the rules of its organisation's writes (no
 * credential outside the site's namespace, no path on the server). Checked before any credential is
 * looked up, so a refused name is not even said to be set.
 */
function refuseOverreach(siteId: string, at: SiteEntryAt | null, entry: CandidateEntry, registry: PluginRegistry) {
  const current: JsonObject = at?.entry ?? {};
  const sources = Array.isArray(current.sources) ? current.sources : [];
  refuseOrganisationOverreach(siteId, current, { ...current, sources: [...sources, entry] }, registry);
}

async function jobOf(
  runtime: CoreRuntime,
  site: CoreSite,
  input: ProbeInput,
  at: SiteEntryAt | null,
  upstream: UpstreamSeams,
  operator: boolean,
) {
  // The site's settings, not its storage: a probe reaches the upstream and the state folder only.
  const config = await runtime.siteSettings(site.id);
  const registry = await loadRegistry();
  const scrubs = { scrub: scrubberFor(site.privateValues), scrubField: fieldScrubberFor(site.privateValues) };
  const base = { registry, credentials: credentialsOfRuntime(runtime), ...scrubs, upstream };
  const candidate = input.candidate as CandidateEntry | undefined;
  const saved = input.source ?? savedAlready(at, candidate);
  if (saved !== undefined) {
    return { ok: true as const, job: { ...base, site: config, source: findSource(config, saved) } };
  }
  const checked = checkCandidate(config, candidate as CandidateEntry, registry, { operator });
  if (!checked.ok) return { ok: false as const, fields: checked.fields };
  if (!operator) refuseOverreach(site.id, at, candidate as CandidateEntry, registry);
  return { ok: true as const, job: { ...base, site: checked.site, source: checked.source } };
}

/** `upstream`: how the plugin reaches its upstream (tests: a local fake); absent: the public network. */
export async function probeSource(
  runtime: CoreRuntime,
  site: CoreSite,
  input: ProbeInput,
  upstream: UpstreamSeams = {},
  { operator = false }: { operator?: boolean } = {},
): Promise<ProbeAnswer> {
  const at = await entryAt(runtime, site.id);
  const revision = at?.revision ?? null;
  const prepared = await jobOf(runtime, site, input, at, upstream, operator);
  if (!prepared.ok) return refused(site.id, revision, input.candidate as CandidateEntry, prepared.fields);
  const { job } = prepared;
  const credentials = await credentialsOfSource(job.credentials, site.id, job.source);
  const connection = withShareHint(await probeConnection(job), credentials);
  const listed =
    input.listing && connection.ok ? await listingPart(job, input.listing.max ?? DEFAULT_LISTING_MAX) : null;
  return {
    site: site.id,
    revision,
    source: job.source.id,
    plugin: job.source.plugin,
    fields: {},
    credentials,
    connection,
    listing: listed?.listing ?? null,
    layout: listed?.layout ?? null,
    suggestions: listed?.suggestions ?? { owns: [], overlaps: [] },
    checkedAt: new Date().toISOString(),
  };
}

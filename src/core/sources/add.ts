// The work of `sources.add` (`foliwake source add`, the dashboard's «Save source»): one new source
// entry into a site's entry, by the same rules as every other write of the site (the loader checks
// the whole entry, the revision must not have moved). It adds only its own source: other sources
// and their `operator` settings are never touched (a new source's own `operator` only with installation authority),
// removal and renaming stay with the CLI and the file.
// Nothing is fetched: the source is synced when someone takes it into preview.
import { serviceAccountFacts } from '../../credentials/service-account.js';
import { type CandidateEntry, OPERATOR_ONLY, checkCandidate, sameEntry } from '../../sources/candidate.js';
import { loadRegistry } from '../../sources/registry.js';
import type { JsonObject } from '../../sites/store/types.js';
import { CoreFailure, refusal } from '../errors.js';
import type { Grant } from '../grants.js';
import { credentialsOfRuntime } from '../credentials/uses.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { refuseOrganisationOverreach } from '../sites/tenant-rules.js';
import type { AddAnswer, AddInput } from './add-schema.js';
import { type SiteEntryAt, readSiteEntry, writeSiteEntry } from './site-entry.js';

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const sourcesOf = (entry: JsonObject): JsonObject[] =>
  Array.isArray(entry.sources) ? entry.sources.filter(isObject) : [];

function invalid(fields: Record<string, string>): CoreFailure {
  const list = Object.entries(fields).map(([path, message]) => ({ path, message }));
  const message = 'The source entry has problems; nothing was saved (see the fields).';
  return new CoreFailure({
    code: 'SOURCE_CONFIG_INVALID',
    category: 'refused',
    retryable: false,
    message,
    fields: list,
  });
}

/** The same entry again: nothing to write. Another entry under that id: refused. */
function existing(at: SiteEntryAt, entry: CandidateEntry): 'none' | 'same' {
  const found = sourcesOf(at.entry).find((source) => source.id === entry.id);
  if (found === undefined) return 'none';
  if (sameEntry(found, entry)) return 'same';
  throw refusal('SOURCE_EXISTS', 'conflict', 'This site has another source with this id; choose another id.');
}

async function nextSteps(runtime: CoreRuntime, site: string, entry: CandidateEntry): Promise<string[]> {
  const steps = [`Take it into preview: foliwake source sync --site ${site} --source ${String(entry.id)}`];
  const names = isObject(entry.credentials) ? Object.values(entry.credentials) : [];
  for (const name of names.filter((n): n is string => typeof n === 'string')) {
    const value = await credentialsOfRuntime(runtime)
      .resolve({ site, name })
      .catch(() => null);
    const account = value === null ? null : serviceAccountFacts(value);
    if (value === null) steps.unshift(`Set the credential ${name}: foliwake credential set ${name} --from-file <file>`);
    if (account) steps.unshift(`Share the Drive folder with ${account.clientEmail} as Viewer.`);
  }
  return steps;
}

function answerOf(
  site: string,
  revision: string,
  unchanged: boolean,
  entry: CandidateEntry,
  steps: string[],
): AddAnswer {
  const owns = Array.isArray(entry.owns) ? entry.owns.filter((o): o is string => typeof o === 'string') : [];
  const mappings = Array.isArray(entry.mappings) ? entry.mappings.length : 0;
  return {
    site,
    revision,
    unchanged,
    source: { id: String(entry.id), plugin: String(entry.plugin), owns, mappings },
    nextSteps: steps,
  };
}

/** The checks of the entry against the site as it is now; a refusal names the fields. */
async function checkEntry(runtime: CoreRuntime, site: CoreSite, entry: CandidateEntry, operator: boolean) {
  if (!operator && Object.hasOwn(entry, 'operator')) {
    throw invalid({ [`sources.${String(entry.id)}.operator`]: OPERATOR_ONLY });
  }
  const checked = checkCandidate(await runtime.siteSettings(site.id), entry, await loadRegistry(), { operator });
  if (!checked.ok) throw invalid(checked.fields);
}

export async function addSource(
  runtime: CoreRuntime,
  site: CoreSite,
  grant: Grant,
  input: AddInput,
): Promise<AddAnswer> {
  const entry = input.entry as CandidateEntry;
  const at = await readSiteEntry(runtime, site.id);
  if (existing(at, entry) === 'same')
    return answerOf(site.id, at.revision, true, entry, await nextSteps(runtime, site.id, entry));
  if (at.revision !== input.expect.revision) {
    throw refusal(
      'CONFIG_CONFLICT',
      'conflict',
      'The site settings changed since they were read; read them again and retry.',
    );
  }
  await checkEntry(runtime, site, entry, grant.installation);
  const next = { ...at.entry, sources: [...sourcesOf(at.entry), entry] };
  if (!grant.installation) refuseOrganisationOverreach(site.id, at.entry, next, await loadRegistry());
  const revision = await writeSiteEntry(runtime, at, site.id, next, grant.principal);
  return answerOf(site.id, revision, false, entry, await nextSteps(runtime, site.id, entry));
}

// The work of `sources.disable` and `sources.enable` (`foliwake source disable|enable`, the dashboard's
// «Disable source» / «Enable source»): the `enabled` flag of one source entry, written by the same rules
// as every other write of the site (the loader checks the whole entry, the revision must not have moved).
// Disabled: `enabled: false`; enabled again: the flag is removed (true is the default), so the source's
// configuration digest is the one its selected snapshot was read with and incremental sync resumes.
// Nothing is fetched, previewed or published here; the site's history keeps who changed it and when.
import type { JsonObject } from '../../sites/store/types.js';
import { LOCAL_MARKDOWN_ID } from '../../sources/local-markdown/index.js';
import { readSelection } from '../../sources/snapshots.js';
import { DEFAULT_ORG } from '../../sites/org.js';
import { refusal } from '../errors.js';
import type { Grant } from '../grants.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { refuseOrganisationOverreach } from '../sites/tenant-rules.js';
import { loadRegistry } from '../../sources/registry.js';
import type { EnabledAnswer, EnabledInput } from './enabled-schema.js';
import { type SiteEntryAt, readSiteEntry, writeSiteEntry } from './site-entry.js';

export const SOURCE_ENABLED_AUDIT_ACTION = 'site.source.enabled';
export const SOURCE_DISABLED_AUDIT_ACTION = 'site.source.disabled';

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const sourcesOf = (entry: JsonObject): JsonObject[] =>
  Array.isArray(entry.sources) ? entry.sources.filter(isObject) : [];

const unknownSource = () => refusal('SOURCE_UNKNOWN', 'not_found', 'This site has no such content source.');

const workingFolder = () =>
  refusal(
    'SOURCE_WORKING_FOLDER',
    'refused',
    'A local Markdown folder has no kept snapshot: preview and publish read the folder itself. ' +
      'Move its pages away or remove the source from the settings file instead.',
  );

const retired = () =>
  refusal('SOURCE_RETIRED', 'refused', 'This source was removed from the site for good; it is not enabled again.');

const conflict = () =>
  refusal('CONFIG_CONFLICT', 'conflict', 'The site settings changed since they were read; read them again and retry.');

/** The source entry as written; SOURCE_UNKNOWN when the site has none under that id. */
function entryOf(at: SiteEntryAt, sourceId: string): JsonObject {
  const found = sourcesOf(at.entry).find((source) => source.id === sourceId);
  if (found === undefined) throw unknownSource();
  return found;
}

/** The entry with `enabled` set on the one source: false is written, true removes the flag. */
function withEnabled(entry: JsonObject, sourceId: string, enabled: boolean): JsonObject {
  const sources = sourcesOf(entry).map((source) => {
    if (source.id !== sourceId) return source;
    const { enabled: _old, ...rest } = source;
    void _old;
    return enabled ? rest : { ...rest, enabled: false };
  });
  return { ...entry, sources };
}

async function selectedOf(runtime: CoreRuntime, site: CoreSite, sourceId: string): Promise<string | null> {
  const settings = await runtime.siteSettings(site.id);
  return (await readSelection(settings, sourceId))?.snapshot ?? null;
}

function audit(runtime: CoreRuntime, site: CoreSite, grant: Grant, sourceId: string, enabled: boolean): void {
  const action = enabled ? SOURCE_ENABLED_AUDIT_ACTION : SOURCE_DISABLED_AUDIT_ACTION;
  const details = { site: site.id, source: sourceId };
  runtime.people?.audit({ action, org: site.org ?? DEFAULT_ORG, details }, grant.principal);
}

/** Switches one source off (`enabled: false`) or on, at the revision the caller saw (or the current one). */
export async function setSourceEnabled(
  runtime: CoreRuntime,
  site: CoreSite,
  grant: Grant,
  input: EnabledInput,
  enabled: boolean,
): Promise<EnabledAnswer> {
  const at = await readSiteEntry(runtime, site.id);
  const entry = entryOf(at, input.source);
  if (entry.plugin === LOCAL_MARKDOWN_ID && !enabled) throw workingFolder();
  if (enabled && (await runtime.siteSettings(site.id)).retired?.includes(input.source)) throw retired();
  const answer = async (revision: string, unchanged: boolean): Promise<EnabledAnswer> => ({
    site: site.id,
    source: input.source,
    enabled,
    revision,
    unchanged,
    selected: await selectedOf(runtime, site, input.source),
  });
  if ((entry.enabled !== false) === enabled) return answer(at.revision, true);
  if (input.expect && input.expect.revision !== at.revision) throw conflict();
  const next = withEnabled(at.entry, input.source, enabled);
  if (!grant.installation) refuseOrganisationOverreach(site.id, at.entry, next, await loadRegistry());
  const revision = await writeSiteEntry(runtime, at, site.id, next, grant.principal);
  audit(runtime, site, grant, input.source, enabled);
  return answer(revision, false);
}

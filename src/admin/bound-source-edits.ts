// What an edit of a site's `sources` may not do to sources the state database knows: a bound one keeps its ID and
// its plugin, and one taken out for good does not come back. Only what the edit itself introduces is refused.
import type { Site } from '../sites/config.js';
import type { JsonObject } from '../sites/store/types.js';
import { retiredIdText } from '../sources/candidate.js';
import { REMOVAL } from '../sources/bound-sources.js';
import { EMPTY_IDENTITY, type IdentityState, boundSourceProblems, readIdentityFile } from '../sources/identity.js';
import type { SourceValidation } from './sources.js';

type EditProblems = Pick<SourceValidation, 'code' | 'fields'>;

const idOf = (entry: JsonObject): string => String(entry.id);

export const notRemovedHere = (id: string): string =>
  `Removing source "${id}" is not possible here: pause it, then remove it for good (core sources.remove). ` +
  'A source is never renamed.';

/** New entries that name a source taken out of the site for good. */
function returningSources(site: Site, before: readonly JsonObject[], after: readonly JsonObject[]): EditProblems {
  const known = new Set(before.map(idOf));
  const returning = after.map(idOf).filter((id) => !known.has(id) && site.retired?.includes(id));
  const fields = Object.fromEntries(returning.map((id) => [`sources.${id}.id`, retiredIdText(id)]));
  return { code: returning.length > 0 ? 'SOURCE_CONFIG_INVALID' : null, fields };
}

/** `before`: the entries of the file (null: a new site); `after`: those of the edit. */
export async function boundEditProblems(
  site: Site,
  before: readonly JsonObject[] | null,
  after: readonly JsonObject[],
): Promise<EditProblems> {
  const { code: returned, fields } = returningSources(site, before ?? [], after);
  let code: EditProblems['code'] = returned;
  const identity = await readIdentityFile(site.dbPath, site.id).catch(() => EMPTY_IDENTITY);
  const picks = (before ?? []).map((entry) => ({ id: idOf(entry), plugin: String(entry.plugin) }));
  const existing = new Set(boundSourceProblems(identity, picks).map((problem) => problem.message));
  for (const problem of boundSourceProblems(identity, site.sources)) {
    if (before !== null && existing.has(problem.message)) continue;
    const id = /source "([^"]+)"/.exec(problem.message)?.[1] ?? '';
    const isPluginChange = problem.code === 'SOURCE_BOUND_PLUGIN_CHANGED';
    fields[isPluginChange ? `sources.${id}.plugin` : `sources.${id}`] = problem.message;
    if (problem.code === 'SOURCE_BOUND_PLUGIN_CHANGED') code = problem.code;
    if (problem.code === 'SOURCE_BOUND_ID_REMOVED') code = problem.code;
  }
  return { code, fields };
}

/** The sources with bound pages and how many each has, without those taken out for good. */
export function boundSourcesOf({ sourceIds, bindings, retired }: IdentityState) {
  const pagesOf = (source: string): number => bindings.filter((binding) => binding.source === source).length;
  const gone = new Set(retired.map((row) => row.source));
  const rows = sourceIds.map(({ source, plugin }) => ({ source, plugin, pages: pagesOf(source) }));
  return rows.filter(({ source, pages }) => pages > 0 && !gone.has(source));
}

/** Entries the settings still have of sources taken out for good: said, and read by nothing. */
export function retiredEntryDiagnostics(site: Site | null, entries: readonly JsonObject[]) {
  const left = entries.map(idOf).filter((id) => site?.retired?.includes(id));
  return left.map((id) => ({
    code: 'SOURCE_RETIRED',
    severity: 'warning' as const,
    source: id,
    message:
      `Source "${id}" was removed from this site for good, and the settings still name it. Nothing reads it. ` +
      `Remove it again (${REMOVAL}): that takes the entry out.`,
  }));
}

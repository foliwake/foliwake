// A new source entry checked against one site before anything is written (`sources.probe`,
// `sources.add`): the loader's own rules for one entry (resolveSources), ownership against the
// site's other sources, the plugin's settings (checkSourcesWithRegistry), and an id not yet used.
// Problems are keyed by field (`sources.<id>.owns`), as the dashboard's forms show them.
// Nothing here is written, contacted or logged.
import path from 'node:path';

import {
  type SourceConfig,
  checkSourcesWithRegistry,
  formatSourceProblem,
  ownershipProblems,
  resolveSources,
} from './config.js';
import { canonicalJson } from '../shared/canonical.js';
import { fieldOfRegistryProblem, fieldOfSourceProblem } from './problem-fields.js';
import type { PluginRegistry } from './registry.js';
import type { SourceSite } from './snapshots.js';

export type CandidateEntry = Record<string, unknown>;

/** Whether two entries say the same (key order and object prototypes aside: a checked input has none). */
export function sameEntry(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

export interface CandidateSite extends SourceSite {
  configFile: string;
}

export type CheckedCandidate =
  { ok: true; source: SourceConfig; site: SourceSite } | { ok: false; fields: Record<string, string> };

export const OPERATOR_ONLY =
  "Operator-only setting (allowPrivateHosts, httpsPorts, limits): only the installation's owner names it " +
  '(`source add --allow-private-host`, or the configuration file).';

function addProblem(fields: Record<string, string>, field: string, message: string): void {
  fields[field] = fields[field] ? `${fields[field]}; ${message}` : message;
}

const idOf = (entry: CandidateEntry): string => (typeof entry.id === 'string' && entry.id ? entry.id : '(new)');

/** The entry alone, by the loader's rules: its own problems by field, or the resolved source. */
function resolveEntryAlone(site: CandidateSite, entry: CandidateEntry, fields: Record<string, string>) {
  const resolved = resolveSources([entry], { configDir: path.dirname(site.configFile) });
  if (resolved.ok) return resolved.sources[0] ?? null;
  for (const problem of resolved.problems) {
    const text = formatSourceProblem(problem);
    const field = fieldOfSourceProblem(text, [entry]) ?? `sources.${idOf(entry)}`;
    addProblem(fields, field, text.replace(/^(SOURCE_[A-Z_]+): sources\[\d+\](?: \([^)]*\))?: /, ''));
  }
  return null;
}

function ownershipAgainst(others: readonly SourceConfig[], source: SourceConfig, fields: Record<string, string>): void {
  for (const problem of ownershipProblems([...others, source])) {
    if (problem.message.includes(`"${source.id}"`)) addProblem(fields, `sources.${source.id}.owns`, problem.message);
  }
}

/** Why the ID of a source taken out for good names no new one: the pages it had keep their IDs, and its owner. */
export function retiredIdText(id: string): string {
  return `Source "${id}" was removed from this site for good, and its id is not used again; choose another id.`;
}

function pluginSettings(source: SourceConfig, registry: PluginRegistry, fields: Record<string, string>): void {
  if (!registry.get(source.plugin)) {
    const why = (registry.unavailableReason(source.plugin) ?? `plugin "${source.plugin}" is not available`).replace(
      /\.$/,
      '',
    );
    addProblem(fields, `sources.${source.id}.plugin`, `${why}. A new source must use an installed, compatible plugin.`);
    return;
  }
  for (const problem of checkSourcesWithRegistry([source], registry)) {
    addProblem(fields, fieldOfRegistryProblem(problem), problem.message);
  }
}

/**
 * The candidate checked against `site`; with no problem, the site as it would be with it. `operator`: the caller
 * holds installation authority and may name the source's `operator` settings (private hosts, ports, limits).
 */
export function checkCandidate(
  site: CandidateSite,
  entry: CandidateEntry,
  registry: PluginRegistry,
  { operator = false }: { operator?: boolean } = {},
): CheckedCandidate {
  const fields: Record<string, string> = {};
  const id = idOf(entry);
  if (!operator && Object.hasOwn(entry, 'operator')) addProblem(fields, `sources.${id}.operator`, OPERATOR_ONLY);
  if (site.sources.some((source) => source.id === id)) {
    addProblem(fields, `sources.${id}.id`, `Source "${id}" already exists in this site; choose another id.`);
  }
  if (site.retired?.includes(id)) addProblem(fields, `sources.${id}.id`, retiredIdText(id));
  const source = resolveEntryAlone(site, entry, fields);
  if (source !== null) {
    ownershipAgainst(site.sources, source, fields);
    pluginSettings(source, registry, fields);
  }
  if (source === null || Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, source, site: { ...site, sources: [...site.sources, source] } };
}

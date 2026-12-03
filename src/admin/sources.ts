// Content-source integration of the admin API (on top of the
// content-source foundation).
//
// Everything plugin-related is read from the foundation, never re-implemented:
// - the plugin registry (src/sources/registry.ts loadRegistry: bundled +
//   foliwake.plugins.json, planned catalog, registry problems);
// - per-source state (src/sources/snapshots.ts summarizeSources, read-only
//   reads of selected.json, manifests and the attempts table) and identity
//   (src/sources/identity.ts readIdentityFile, boundSourceProblems);
// - settings validation (src/sites/config.ts parseProjectConfig for the
//   structure, src/sources/config.ts checkSourcesWithRegistry for the plugin);
// - connection checks (src/sources/coordinator.ts checkSourceConnection).
//
// Nothing here syncs, selects, binds, previews or publishes. Source
// checks are remembered in memory only (lost when `foliwake admin` restarts).
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Env } from '@foliwake/release-formats/brand';
import type { Site } from '../sites/config.js';
import { type SourceConfig, type SourceProblem, checkSourcesWithRegistry } from '../sources/config.js';
import { checkSourceConnection } from '../sources/coordinator.js';
import { EMPTY_IDENTITY, type IdentityState, boundSourceProblems, readIdentityFile } from '../sources/identity.js';
import { LOCAL_MARKDOWN_ID } from '../sources/local-markdown/index.js';
import { type PluginRegistry, loadRegistry } from '../sources/registry.js';
import { type SourceSummary, summarizeSources } from '../sources/snapshots.js';
import { Coalescer } from './checks.js';
import type { JsonObject } from './config-file.js';
import { ApiError } from './errors.js';
import { credentialProviderFor } from '../credentials/provider.js';
import { fieldOfRegistryProblem } from '../sources/problem-fields.js';

const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The registry of this admin process (loaded once per registry file; a plugin change needs a restart). */
export function registryOf(env: Env): Promise<PluginRegistry> {
  return loadRegistry({ env });
}

// ---------------------------------------------------------------- GET /api/plugins

/**
 * `GET /api/plugins`:
 * `{ plugins, planned, problems }`. `plugins` holds the registered plugins
 * (`status: 'installed'`, full descriptor), the IDs and packages the registry
 * refused (`status: 'unavailable'`: a shipped connector that fails to load, a
 * missing or broken package; the reason is the real problem with its remedy)
 * and the shipped connectors the registry file does not select
 * (`status: 'disabled'`, "Disabled by configuration", with how to enable
 * them), none with a schema; `planned` the informational catalog of providers
 * nobody ships yet; `problems` every registry problem as text. Every entry
 * carries `origin` (`bundled` | `shipped` | `package`, null when unknown).
 */
export function pluginsView(registry: PluginRegistry) {
  const installed = [...registry.plugins.values()].map((p) => ({
    id: p.id,
    displayName: p.descriptor.displayName,
    package: p.package,
    bundled: p.bundled,
    origin: p.origin,
    packageVersion: p.packageVersion,
    apiVersion: p.apiVersion,
    normalizationVersion: p.normalizationVersion,
    configSchema: p.descriptor.configSchema,
    credentialSchema: p.descriptor.credentialSchema,
    capabilities: p.descriptor.capabilities,
    help: p.descriptor.help,
    status: 'installed' as const,
  }));
  const unavailable = registry.unavailable.map((p) => ({ id: p.id, displayName: p.displayName, package: p.package, origin: p.origin, status: 'unavailable' as const, code: p.code, reason: p.reason, fault: p.fault, registryFile: p.registryFile }));
  const disabled = registry.disabled.map((p) => ({ id: p.id, displayName: p.displayName, package: p.package, origin: p.origin, group: p.group, status: 'disabled' as const, reason: p.reason }));
  return {
    plugins: [...installed, ...unavailable, ...disabled],
    planned: registry.planned.map((p) => ({ id: p.id, displayName: p.displayName, group: p.group, status: 'planned' as const, reason: p.reason })),
    problems: registry.problems.map((p) => `${p.code}: ${p.message}`),
  };
}

/** `installed`, `disabled` (shipped, not selected by the registry file), `planned` or `unavailable` (not registered, failed to load, incompatible) and why. */
export function pluginState(registry: PluginRegistry, pluginId: string): { state: 'installed' | 'disabled' | 'planned' | 'unavailable'; reason: string | null } {
  if (registry.get(pluginId)) return { state: 'installed', reason: null };
  const reason = (registry.unavailableReason(pluginId) ?? `plugin "${pluginId}" is not available`).replace(/\.$/, '');
  const state = registry.stateOf(pluginId);
  return { state: state === 'disabled' || state === 'planned' ? state : 'unavailable', reason };
}

// ---------------------------------------------------------------- connection checks

/** `states.check` of a source. */
export interface SourceCheckState {
  ok: boolean;
  at: string;
  target: string;
  configRevision: string;
  code: string | null;
  message: string;
}

export interface SourceCheckResult {
  ok: boolean;
  checkedAt: string;
  /** The source's `configDigest` the check tested (Q7 working answer). */
  revision: string;
  target: string;
  message: string;
  /** First diagnostic code of a failed check (e.g. SOURCE_UNSUPPORTED), else null. */
  code: string | null;
  /** Upstream revision / binding the plugin reported (a check never changes the accepted binding). */
  upstreamRevision: string | null;
  binding: string | null;
  items: Array<{ name: string; ok: boolean; message: string }>;
}

/** Bounded, coalesced source connection checks; the last result per source is kept in memory. */
export class SourceChecks {
  readonly #last = new Map<string, SourceCheckState>();
  readonly #coalescer = new Coalescer();
  readonly #scratch: string;

  constructor(scratchDir = path.join(tmpdir(), `foliwake-admin-checks-${process.getuid?.() ?? 'user'}`)) {
    this.#scratch = scratchDir;
  }

  last(siteId: string, sourceId: string): SourceCheckState | null {
    return this.#last.get(`${siteId}\0${sourceId}`) ?? null;
  }

  async run(site: Site, sourceId: string, { registry, env, timeoutMs }: { registry: PluginRegistry; env: Env; timeoutMs: number }): Promise<SourceCheckResult> {
    const source = site.sources.find((s) => s.id === sourceId);
    if (!source) throw new ApiError(404, 'SOURCE_UNKNOWN', `Site "${site.id}" has no content source "${sourceId}".`);
    const plugin = pluginState(registry, source.plugin);
    if (plugin.state !== 'installed') throw new ApiError(422, 'SOURCE_PLUGIN_UNAVAILABLE', `Source "${sourceId}" cannot be checked: ${plugin.reason}`);
    const revision = source.configDigest;
    return this.#coalescer.run(`${site.id}\0${sourceId}\0${revision}`, async () => {
      await mkdir(this.#scratch, { recursive: true, mode: 0o700 });
      // The foundation aborts the plugin operation at the deadline and ends the
      // session (pending operations awaited, bounded; scratch removed) before it returns.
      const outcome = await checkSourceConnection(site, sourceId, { registry, env, timeoutMs, cancelGraceMs: 2_000, scratchDir: this.#scratch });
      const first = outcome.diagnostics.find((d) => d.severity === 'error') ?? outcome.diagnostics[0] ?? null;
      const code = outcome.ok ? null : (first?.code ?? 'SOURCE_UNAVAILABLE');
      const message = outcome.ok
        ? `Connected to ${outcome.target}${outcome.revision ? ` (upstream revision ${outcome.revision})` : ''}. This proves the connection only: nothing was synced, previewed or published.`
        : code === 'SOURCE_UNSUPPORTED'
          ? `Not supported on this server (SOURCE_UNSUPPORTED): ${first?.message ?? 'this source\'s transport cannot run here'} Nothing was fetched; this is not a successful check.`
          : `${code}: ${first?.message ?? 'the check failed'}`;
      const result: SourceCheckResult = {
        ok: outcome.ok,
        checkedAt: new Date().toISOString(),
        revision,
        target: outcome.target,
        message,
        code,
        upstreamRevision: outcome.revision,
        binding: outcome.binding,
        items: outcome.diagnostics.map((d) => ({ name: d.code, ok: d.severity !== 'error', message: d.message })),
      };
      this.#last.set(`${site.id}\0${sourceId}`, { ok: result.ok, at: result.checkedAt, target: result.target, configRevision: revision, code, message });
      return result;
    });
  }
}

// ---------------------------------------------------------------- site view: sources, states, identity

/** A site-level diagnostic; delivery of the site is never affected by these. */
export interface SiteDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  source: string | null;
  message: string;
}

/** Codes of the identity ledger / release provenance. */
const IDENTITY_CODES = new Set([
  'SOURCE_IDENTITY_MISMATCH',
  'SOURCE_IDENTITY_UNVERIFIED',
  'SOURCE_STATE_MISSING',
  'SOURCE_STATE_STALE',
  'SOURCE_FOREIGN_STATE',
  'SOURCE_PROVENANCE_MISSING',
  'SOURCE_PROVENANCE_INVALID',
  'SOURCE_HISTORY_LIMIT',
  'SOURCE_BINDING_CHANGED',
  'SOURCE_ID_CONFLICT',
  'SOURCE_OWNERSHIP_UNACCEPTED',
]);

/** The pinned revision of a snapshot-mode source (its selected snapshot). */
interface PinnedState {
  snapshot: string;
  sequence: number;
  /** Upstream revision (commit SHA, Drive version…) when the plugin reports one. */
  revision: string | null;
  at: string;
  items: number;
}

type SyncState =
  | 'never'
  | ({ errors: number; current: boolean } & PinnedState)
  | { failed: true; at: string; reason: string; code: string | null; attempt: number; selected: PinnedState | null };

function pinned(summary: SourceSummary): PinnedState | null {
  const s = summary.selected;
  return s ? { snapshot: s.snapshot, sequence: s.sequence, revision: s.revision, at: s.selected_at, items: s.items } : null;
}

function syncState(summary: SourceSummary | undefined): SyncState {
  if (!summary) return 'never';
  const latest = summary.latestAttempt;
  if (summary.stale && latest) return { failed: true, at: latest.finished_at ?? '', code: latest.code, attempt: latest.sequence, selected: pinned(summary), reason: `${latest.code ?? latest.status}: the latest sync (attempt ${latest.sequence}) was not accepted; ${latest.errors} error(s)${summary.selected ? `; snapshot ${summary.selected.snapshot} stays selected` : '; nothing is selected'}.` };
  const selected = pinned(summary);
  if (selected && summary.selected) return { ...selected, errors: 0, current: summary.selected.current };
  return 'never';
}

type CredentialStatus = { env: string; status: 'set' | 'missing' };

/** Whether each credential name of these source entries has a value, through the credential resolver. */
async function credentialStates(entries: readonly JsonObject[], env: Env): Promise<Map<string, boolean>> {
  const provider = credentialProviderFor(env);
  const referenced = (entry: JsonObject) => (isObject(entry.credentials) ? Object.values(entry.credentials) : []);
  const names = new Set(entries.flatMap(referenced));
  const states = new Map<string, boolean>();
  for (const name of names) {
    if (typeof name === 'string') states.set(name, (await provider.describe(name).catch(() => null))?.set === true);
  }
  return states;
}

const credentialView = (credentials: unknown, states: Map<string, boolean>): Record<string, CredentialStatus> => {
  const out: Record<string, CredentialStatus> = {};
  if (!isObject(credentials)) return out;
  for (const [field, name] of Object.entries(credentials)) {
    if (typeof name === 'string') out[field] = { env: name, status: states.get(name) ? 'set' : 'missing' };
  }
  return out;
};

/** Raw `sources` entries of a site entry. */
export function rawSourcesOf(raw: JsonObject): JsonObject[] {
  return Array.isArray(raw.sources) ? raw.sources.filter(isObject) : [];
}

/** `SiteView.sources`, `SiteView.identity` and `SiteView.diagnostics` (read-only: config, local state files, the registry). */
export async function siteSources(raw: JsonObject, site: Site | null, { registry, env, checks }: { registry: PluginRegistry; env: Env; checks: SourceChecks }) {
  const diagnostics: SiteDiagnostic[] = [];
  const summaries = new Map<string, SourceSummary>();
  let identity: IdentityState = EMPTY_IDENTITY;
  if (site) {
    try {
      for (const s of (await summarizeSources(site, registry)).sources) summaries.set(s.id, s);
    } catch (error) {
      diagnostics.push({ code: 'SOURCE_STATE_UNREADABLE', severity: 'warning', source: null, message: `The sync state of this site could not be read (${error instanceof Error ? error.message : String(error)}). Delivery is not affected.` });
    }
    try {
      identity = await readIdentityFile(site.dbPath, site.id);
    } catch (error) {
      diagnostics.push({ code: 'SOURCE_STATE_UNREADABLE', severity: 'warning', source: null, message: `The identity ledger of this site could not be read (${error instanceof Error ? error.message : String(error)}). Delivery is not affected.` });
    }
    for (const p of boundSourceProblems(identity, site.sources)) diagnostics.push({ code: p.code, severity: 'error', source: null, message: `${p.message} Sync, preview and publish of this site refuse until it is fixed; delivery is not affected.` });
  }
  const resolved = new Map<string, SourceConfig>((site?.sources ?? []).map((s) => [s.id, s]));
  const states = await credentialStates(rawSourcesOf(raw), env);
  const sources = rawSourcesOf(raw).map((entry) => {
    const id = typeof entry.id === 'string' ? entry.id : '';
    const pluginId = typeof entry.plugin === 'string' ? entry.plugin : '';
    const config = resolved.get(id) ?? null;
    const plugin = pluginState(registry, pluginId);
    const enabled = entry.enabled !== false;
    const summary = summaries.get(id);
    const check = checks.last(raw.id as string, id);
    if (plugin.state !== 'installed') {
      diagnostics.push({
        code: 'SOURCE_PLUGIN_UNAVAILABLE',
        severity: enabled ? 'error' : 'warning',
        source: id,
        message: `Source "${id}": ${plugin.reason}. ${enabled ? 'It cannot be checked or synced until the operator installs a compatible plugin (or disables the source).' : 'The source is disabled; it keeps its ownership and selected snapshot.'} Delivery and the other sources are not affected.`,
      });
    }
    const latest = summary?.latestAttempt;
    if (latest?.code && IDENTITY_CODES.has(latest.code)) {
      diagnostics.push({ code: latest.code, severity: 'error', source: id, message: `The latest sync of source "${id}" (attempt ${latest.sequence}, ${latest.finished_at ?? 'running'}) stopped with ${latest.code}. Delivery is not affected; see \`foliwake source list\` and the operator guide (identity/provenance problems are fixed by restoring state, never by the dashboard).` });
    }
    return {
      id,
      plugin: pluginId,
      displayName: typeof entry.displayName === 'string' ? entry.displayName : (summary?.displayName ?? id),
      owns: Array.isArray(entry.owns) ? entry.owns.filter((o): o is string => typeof o === 'string') : [],
      enabled,
      mode: pluginId === LOCAL_MARKDOWN_ID ? 'working-folder' : 'snapshot',
      settings: isObject(entry.settings) ? entry.settings : {},
      resolvedSettings: config ? config.settings : null,
      credentials: credentialView(entry.credentials, states),
      /** Operator-only (see the content-source plugins contract): shown read-only, never editable here. */
      operator: isObject(entry.operator) ? entry.operator : null,
      states: {
        plugin: plugin.state,
        ...(plugin.reason ? { pluginReason: plugin.reason } : {}),
        config: { revision: config?.configDigest ?? null },
        check: check ?? 'never',
        sync: syncState(summary),
      },
      latestAttempt: summary?.latestAttempt ?? null,
      stale: summary?.stale ?? false,
    };
  });
  const count = (state: string) => identity.ledger.filter((r) => r.state === state).length;
  return {
    sources,
    identity: {
      ledger: { observed: count('observed'), bound: count('bound'), published: count('published') },
      acceptances: identity.acceptances.length,
      backfilledAt: identity.backfilledAt,
      verifiedHeads: identity.heads,
      boundSources: identity.sourceIds.filter((row) => identity.bindings.some((b) => b.source === row.source)).map((row) => ({ source: row.source, plugin: row.plugin, pages: identity.bindings.filter((b) => b.source === row.source).length })),
    },
    diagnostics,
  };
}

// ---------------------------------------------------------------- editing `sources`

/** Codes of a refused source edit (422). */
export type SourceEditCode = 'SOURCE_OPERATOR_ONLY' | 'SOURCE_REMOVAL_CLI_ONLY';

export interface SourcesMerge {
  sources: unknown[];
  /** Field → message of refused parts. */
  fields: Record<string, string>;
  code: SourceEditCode | null;
  /** IDs of sources of the file that the request no longer lists. */
  removed: string[];
}

const OPERATOR_ONLY = 'Operator-only setting (allowPrivateHosts, httpsPorts, limits): it is never changed through ordinary source editing and is kept exactly as in the file.';

/**
 * Merges the requested `sources` list over the file's (Q2 working answer):
 * entries are matched by `id`; editable keys come from the request (absent =
 * removed), `operator` is always taken from the file byte-for-byte (a request
 * that changes or adds one is refused); a source of the file missing from the
 * request is a removal or rename — CLI-only (a bound one is reported with the
 * foundation's SOURCE_BOUND_ID_REMOVED by the caller).
 */
export function mergeSources(current: unknown, requested: unknown): SourcesMerge {
  const fields: Record<string, string> = {};
  let code: SourceEditCode | null = null;
  if (!Array.isArray(requested)) return { sources: [], fields: { sources: '"sources" must be a list of source entries.' }, code: null, removed: [] };
  const before = Array.isArray(current) ? current.filter(isObject) : [];
  const out: unknown[] = [];
  for (const entry of requested) {
    if (!isObject(entry)) {
      out.push(structuredClone(entry));
      continue;
    }
    const id = typeof entry.id === 'string' ? entry.id : '';
    const old = before.find((s) => s.id === id);
    if (!old) {
      if (Object.hasOwn(entry, 'operator')) {
        fields[`sources.${id || '(new)'}.operator`] = OPERATOR_ONLY;
        code = 'SOURCE_OPERATOR_ONLY';
      }
      const fresh = structuredClone(entry);
      delete fresh.operator;
      out.push(fresh);
      continue;
    }
    if (Object.hasOwn(entry, 'operator') && !isDeepStrictEqual(entry.operator, old.operator)) {
      fields[`sources.${id}.operator`] = OPERATOR_ONLY;
      code = 'SOURCE_OPERATOR_ONLY';
    }
    // Current key order; `operator` from the file; new keys appended.
    const merged: JsonObject = {};
    for (const key of Object.keys(old)) {
      if (key === 'operator') merged.operator = structuredClone(old.operator);
      else if (Object.hasOwn(entry, key)) merged[key] = structuredClone(entry[key]);
    }
    for (const key of Object.keys(entry)) if (key !== 'operator' && !Object.hasOwn(merged, key)) merged[key] = structuredClone(entry[key]);
    out.push(merged);
  }
  const listed = new Set(requested.filter(isObject).map((s) => s.id));
  const removed = before.map((s) => (typeof s.id === 'string' ? s.id : '')).filter((id) => id && !listed.has(id));
  for (const id of removed) {
    fields[`sources.${id}`] = `Removing or renaming source "${id}" is CLI-only (edit the file; a bound source cannot be removed or renamed at all — disable it instead with enabled: false).`;
    code ??= 'SOURCE_REMOVAL_CLI_ONLY';
  }
  return { sources: out, fields, code, removed };
}

// ---------------------------------------------------------------- validation against the registry

export { fieldOfSourceProblem } from '../sources/problem-fields.js';

export interface SourceValidation {
  code: 'SOURCE_PLUGIN_UNAVAILABLE' | 'SOURCE_CONFIG_INVALID' | 'SOURCE_BOUND_ID_REMOVED' | 'SOURCE_BOUND_PLUGIN_CHANGED' | null;
  fields: Record<string, string>;
  problems: string[];
}

/**
 * Plugin-dependent checks of ONE site's candidate sources (decision B
 * narrowed): only sources that are new or changed against the file are
 * resolved against the registry (`checkSourcesWithRegistry`: enabled ones;
 * a new source must name an installed plugin even when disabled), so an
 * unavailable plugin of an unchanged source — of this site or of any other
 * site — never blocks a save. Bound sources (identity ledger) must keep their
 * ID and plugin (foundation codes), but only problems the edit introduces are
 * refused.
 */
export async function validateSiteSources({ site, afterRaw, beforeRaw, registry }: { site: Site; afterRaw: JsonObject; beforeRaw: JsonObject | null; registry: PluginRegistry }): Promise<SourceValidation> {
  const fields: Record<string, string> = {};
  const problems: string[] = [];
  let code: SourceValidation['code'] = null;
  const before = beforeRaw ? rawSourcesOf(beforeRaw) : [];
  const after = rawSourcesOf(afterRaw);
  const changed: SourceConfig[] = [];
  for (const source of site.sources) {
    const old = before.find((s) => s.id === source.id);
    if (!old) {
      if (!registry.get(source.plugin)) {
        const why = (registry.unavailableReason(source.plugin) ?? `plugin "${source.plugin}" is not available`).replace(/\.$/, '');
        fields[`sources.${source.id}.plugin`] = `${why}. A new source must use an installed, compatible plugin.`;
        code = 'SOURCE_PLUGIN_UNAVAILABLE';
        continue;
      }
      changed.push(source);
    } else if (!isDeepStrictEqual(old, after.find((s) => s.id === source.id))) changed.push(source);
  }
  for (const problem of checkSourcesWithRegistry(changed, registry)) {
    const field = fieldOfRegistryProblem(problem);
    fields[field] = fields[field] ? `${fields[field]}; ${problem.message}` : problem.message;
    if (problem.code === 'SOURCE_PLUGIN_UNAVAILABLE') code = 'SOURCE_PLUGIN_UNAVAILABLE';
    else code ??= 'SOURCE_CONFIG_INVALID';
  }
  // Bound sources: refuse only what this edit introduces.
  let identity: IdentityState = EMPTY_IDENTITY;
  try {
    identity = await readIdentityFile(site.dbPath, site.id);
  } catch {
    identity = EMPTY_IDENTITY;
  }
  const beforePicks = before.map((s) => ({ id: String(s.id), plugin: String(s.plugin) }));
  const existing = new Set(boundSourceProblems(identity, beforePicks).map((p) => p.message));
  for (const problem of boundSourceProblems(identity, site.sources)) {
    if (beforeRaw && existing.has(problem.message)) continue;
    const id = /source "([^"]+)"/.exec(problem.message)?.[1] ?? '';
    fields[problem.code === 'SOURCE_BOUND_PLUGIN_CHANGED' ? `sources.${id}.plugin` : `sources.${id}`] = problem.message;
    code = problem.code === 'SOURCE_BOUND_ID_REMOVED' || problem.code === 'SOURCE_BOUND_PLUGIN_CHANGED' ? problem.code : code;
  }
  return { code, fields, problems };
}

// A site's `sources` configuration.
// Pure: no I/O and no plugin package import.
// sites/config.ts reports the problems among its other configuration problems.
//
// Rules: stable source IDs; `owns` entries never overlap across sources;
// credentials are environment-variable names only. Plugin-dependent checks
// (installed and compatible plugin, its settings schema and validateConfig,
// declared credential fields) run in resolvePluginSource() /
// checkSourcesWithRegistry(), never while loading the configuration: a
// broken or uninstalled plugin cannot stop delivery or unrelated sites.
import { PATH_SEGMENT_RULE, isNormalizedPath, isReservedPath } from '../content/paths.js';
import { type Digest, digestRecord } from '../shared/canonical.js';
import { LOCAL_MARKDOWN_ID } from './local-markdown/index.js';
import { isIP } from 'node:net';
import path from 'node:path';

import { createPlugin as createLocalMarkdown } from './local-markdown/index.js';
import type { PluginRegistry, RegisteredPlugin } from './registry.js';
import { validateSettings } from './schema.js';
import { PLUGIN_ID, validateConfigValidation } from './validate.js';
import { credentialEnvProblem } from '../sites/credential-env.js';
import { reservedCredentialProblem } from '../credentials/reserved.js';
import { type MappingRule, parseMappings } from './mappings.js';

export const SOURCE_ID = /^[a-z][a-z0-9-]{0,39}$/;
/** The `sources` entry with this id is the primary source (bare page IDs). */
export const PRIMARY_SOURCE_ID = 'content';
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const SOURCE_KEYS = ['id', 'plugin', 'owns', 'settings', 'credentials', 'displayName', 'enabled', 'operator', 'mappings'];
const OPERATOR_KEYS = ['allowPrivateHosts', 'httpsPorts', 'maxDownloadBytes', 'maxDiskBytes'];
const MAX_HTTPS_PORTS = 4;
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const MAX_ALLOWED_HOSTS = 50;
const MAX_OWNS = 50;

/** Engine-side source codes (§9) next to the plugin codes of @foliwake/plugin-api. */
export type EngineSourceCode =
  | 'SOURCE_CONFIG_INVALID'
  | 'SOURCE_PLUGIN_UNAVAILABLE'
  | 'SOURCE_API_INCOMPATIBLE'
  | 'SOURCE_UNKNOWN'
  | 'SOURCE_NOT_SYNCED'
  | 'SOURCE_PATH_NOT_OWNED'
  | 'SOURCE_PATH_CONFLICT'
  | 'SOURCE_OWNERSHIP_OVERLAP'
  | 'SOURCE_SYNC_FAILED'
  | 'SOURCE_SYNC_REJECTED'
  | 'SOURCE_ID_CONFLICT'
  | 'SOURCE_IDENTITY_UNVERIFIED'
  | 'SOURCE_BOUND_ID_REMOVED'
  | 'SOURCE_BOUND_PLUGIN_CHANGED'
  | 'SOURCE_BINDING_CHANGED'
  | 'SOURCE_MEDIA_INCOMPLETE'
  | 'SOURCE_OWNERSHIP_UNACCEPTED'
  | 'SOURCE_PUBLISHED_PATH_CONFLICT'
  | 'SOURCE_STATE_MISSING'
  | 'SOURCE_STATE_STALE'
  | 'SOURCE_FOREIGN_STATE'
  | 'SOURCE_IDENTITY_MISMATCH'
  | 'SOURCE_PROVENANCE_MISSING'
  | 'SOURCE_PROVENANCE_INVALID'
  | 'SOURCE_HISTORY_LIMIT'
  /** The selected snapshots kept changing while a preview/publication pinned its content (nothing was changed). */
  | 'SOURCE_SELECTION_CHANGED'
  /** W5: a page selected for live publication was kept from the base snapshot by a scoped update, not read again (nothing was changed). */
  | 'SOURCE_PAGE_NOT_REREAD'
  /** `--content` on a site whose sources need the page ledger (reservation, ownership, published-path and stale-source checks). */
  | 'SOURCE_CONTENT_OVERRIDE_REFUSED';

export class SourceError extends Error {
  readonly code: EngineSourceCode;

  constructor(code: EngineSourceCode, message: string) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
  }
}

/** One normalized `owns` entry: a prefix (and its descendants) or an exact path. */
export interface Ownership {
  kind: 'prefix' | 'exact';
  path: string;
}

/** One resolved entry of a site's `sources`. */
export interface SourceConfig {
  id: string;
  plugin: string;
  displayName: string | null;
  /** Normalized `owns`, as written form (`/help`, `=/`). */
  owns: string[];
  ownership: Ownership[];
  enabled: boolean;
  /**
   * The primary source keeps bare page IDs for its native IDs: the `sources`
   * entry with id `content` (fixed rule).
   */
  primary: boolean;
  /** Bundled plugin (local-markdown): settings resolved at load time. */
  bundled: boolean;
  /** Directory relative settings resolve against (the configuration file's directory). */
  configDir: string;
  /**
   * Bundled plugin: validated settings (`server-path` values absolute).
   * Other plugins: as written, until resolvePluginSource() resolves them.
   */
  settings: Readonly<Record<string, unknown>>;
  /** Credential field → environment variable name (never a value). */
  credentials: Readonly<Record<string, string>>;
  /**
   * Operator-only (`operator.allowPrivateHosts`, outside `settings`): host
   * names or IP literals this source's approved HTTP may reach although they
   * resolve to non-public addresses (a self-hosted CMS on a private network).
   * Never applies to another source; ordinary source editing must not widen it.
   */
  allowPrivateHosts: readonly string[];
  /**
   * Operator-only (`operator.httpsPorts`): HTTPS ports besides
   * 443 for this source. Still parsed, validated and shown in the dashboard,
   * but no engine path reads it in this build: its only consumer, the Git
   * egress proxy, was removed before the merge (kept so existing
   * configuration files stay valid; Git acquisition will define its use).
   */
  httpsPorts?: readonly number[];
  /** Operator-only download budget of one job (`operator.maxDownloadBytes`); null/absent: the plugin or engine default. */
  maxDownloadBytes?: number | null;
  /** Operator-only disk budget of one job's scanDir + scratchDir (`operator.maxDiskBytes`). */
  maxDiskBytes?: number | null;
  /**
   * Path mappings (`mappings`, src/sources/mappings.ts): the engine's rules that give each document its
   * page path and metadata. Absent when the source has none (its pages' front matter decides alone).
   */
  mappings?: readonly MappingRule[];
  /** Digest of the resolved source configuration: a sync captures it at acceptance. Covers `mappings`. */
  configDigest: Digest;
  /**
   * With `mappings` only: the digest of everything but them (configDigest without mappings), what the
   * plugin reads with. The plugin's item cache is scoped by it: changing rules re-reads no upstream file.
   */
  readConfigDigest?: Digest;
}

export interface SourceProblem {
  code: EngineSourceCode;
  message: string;
}

export type SourcesResult = { ok: true; sources: SourceConfig[] } | { ok: false; problems: SourceProblem[] };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A source credential: a name a configuration may hold (credential-env.ts) that a plugin may be given (reserved.ts). */
const credentialNameProblem = (name: string, what: string): string | null =>
  credentialEnvProblem(name, what) ?? reservedCredentialProblem(name, what);

/** `code: message` as listed among configuration problems. */
export function formatSourceProblem(problem: SourceProblem): string {
  return `${problem.code}: ${problem.message}`;
}

/** `/x` (prefix), `=/x` (exact), `/` (whole site); a trailing slash is dropped. */
export function parseOwnership(raw: unknown): { ok: true; ownership: Ownership; text: string } | { ok: false; problem: string } {
  if (typeof raw !== 'string') return { ok: false, problem: '"owns" entries must be strings like "/help", "=/" or "/"' };
  const exact = raw.startsWith('=');
  let value = exact ? raw.slice(1) : raw;
  if (!value.startsWith('/')) return { ok: false, problem: `"owns" entry ${JSON.stringify(raw)} must be an absolute path like "/help" or "=/about"` };
  if (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1);
  if (value.split('/').some((segment) => segment === '.' || segment === '..')) return { ok: false, problem: `"owns" entry ${JSON.stringify(raw)} contains "." or ".."` };
  if (!isNormalizedPath(value)) {
    return { ok: false, problem: `"owns" entry ${JSON.stringify(raw)} is not a normalized page path (${PATH_SEGMENT_RULE})` };
  }
  if (isReservedPath(value)) return { ok: false, problem: `"owns" entry ${JSON.stringify(raw)} is a reserved route` };
  return { ok: true, ownership: { kind: exact ? 'exact' : 'prefix', path: value }, text: `${exact ? '=' : ''}${value}` };
}

const under = (pagePath: string, prefix: string): boolean => prefix === '/' || pagePath === prefix || pagePath.startsWith(`${prefix}/`);

/** True when `pagePath` is covered by one of the entries. */
export function ownsPath(ownership: readonly Ownership[], pagePath: string): boolean {
  return ownership.some((o) => (o.kind === 'exact' ? o.path === pagePath : under(pagePath, o.path)));
}

/** True when two entries can cover the same page path. */
export function overlaps(a: Ownership, b: Ownership): boolean {
  if (a.kind === 'exact' && b.kind === 'exact') return a.path === b.path;
  if (a.kind === 'prefix' && b.kind === 'prefix') return under(a.path, b.path) || under(b.path, a.path);
  const [prefix, exact] = a.kind === 'prefix' ? [a, b] : [b, a];
  return under(exact.path, prefix.path);
}

const show = (o: Ownership): string => `${o.kind === 'exact' ? '=' : ''}${o.path}`;

// Bundled local-markdown is resolved at load time (engine code); other
// plugins' settings stay as written until a command that uses plugins
// resolves them (resolvePluginSource), so loading a configuration never
// imports a plugin package (delivery never depends on one).
function digestOf(source: Omit<SourceConfig, 'configDigest' | 'displayName' | 'ownership' | 'primary' | 'bundled'>): Digest {
  return digestRecord({
    schema: 'source-config/1',
    id: source.id,
    plugin: source.plugin,
    owns: source.owns,
    enabled: source.enabled,
    settings: source.settings,
    credentials: source.credentials,
    ...(source.allowPrivateHosts.length ? { allowPrivateHosts: source.allowPrivateHosts } : {}),
    ...(source.httpsPorts?.length ? { httpsPorts: source.httpsPorts } : {}),
    ...(typeof source.maxDownloadBytes === 'number' ? { maxDownloadBytes: source.maxDownloadBytes } : {}),
    ...(typeof source.maxDiskBytes === 'number' ? { maxDiskBytes: source.maxDiskBytes } : {}),
    // Unresolved settings are relative to the configuration's directory.
    ...(source.plugin === LOCAL_MARKDOWN_ID ? {} : { configDir: source.configDir }),
  });
}

function resolveEntry(entry: unknown, index: number, ctx: { configDir: string }, problems: SourceProblem[]): SourceConfig | null {
  const where = `sources[${index}]${isRecord(entry) && typeof entry.id === 'string' ? ` (${entry.id})` : ''}`;
  const invalid = (message: string, code: EngineSourceCode = 'SOURCE_CONFIG_INVALID'): void => {
    problems.push({ code, message: `${where}: ${message}` });
  };
  if (!isRecord(entry)) {
    invalid('must be an object');
    return null;
  }
  const before = problems.length;
  for (const key of Object.keys(entry)) if (!SOURCE_KEYS.includes(key)) invalid(`unknown key "${key}"`);
  const { id, plugin: pluginId, owns, settings, credentials, displayName, enabled, operator, mappings } = entry;
  let rules: MappingRule[] | null = null;
  if (mappings !== undefined) {
    const parsed = parseMappings(mappings);
    if (!parsed.ok) for (const problem of parsed.problems) invalid(problem);
    else rules = parsed.rules.map((compiled) => compiled.rule);
  }
  const allowPrivateHosts: string[] = [];
  const httpsPorts: number[] = [];
  const operatorLimits: { maxDownloadBytes?: number; maxDiskBytes?: number } = {};
  if (operator !== undefined) {
    if (!isRecord(operator)) invalid('"operator" must be an object of operator-only settings ({"allowPrivateHosts": [...]})');
    else {
      for (const key of Object.keys(operator)) if (!OPERATOR_KEYS.includes(key)) invalid(`unknown key "operator.${key}"`);
      const hosts = operator.allowPrivateHosts;
      if (hosts !== undefined) {
        if (!Array.isArray(hosts) || hosts.length > MAX_ALLOWED_HOSTS) invalid(`"operator.allowPrivateHosts" must be a list of at most ${MAX_ALLOWED_HOSTS} host names or IP addresses`);
        else {
          for (const host of hosts) {
            const value = typeof host === 'string' ? host.trim().toLowerCase().replace(/^\[|\]$/g, '') : '';
            if (!value || (!HOST_NAME.test(value) && isIP(value) === 0)) invalid(`"operator.allowPrivateHosts" entry ${JSON.stringify(host)} is not a host name or IP address`);
            else if (!allowPrivateHosts.includes(value)) allowPrivateHosts.push(value);
          }
        }
      }
      const ports = operator.httpsPorts;
      if (ports !== undefined) {
        if (!Array.isArray(ports) || ports.length > MAX_HTTPS_PORTS || !ports.every((p) => Number.isSafeInteger(p) && p >= 1 && p <= 65535)) invalid(`"operator.httpsPorts" must be a list of at most ${MAX_HTTPS_PORTS} port numbers (1-65535)`);
        else for (const port of ports) if (port !== 443 && !httpsPorts.includes(port)) httpsPorts.push(port);
      }
      for (const key of ['maxDownloadBytes', 'maxDiskBytes'] as const) {
        const value = operator[key];
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid(`"operator.${key}" must be a positive whole number of bytes`);
        else operatorLimits[key] = value;
      }
    }
  }
  if (typeof id !== 'string' || !SOURCE_ID.test(id)) invalid(`"id" must match ${SOURCE_ID}`);
  if (enabled !== undefined && typeof enabled !== 'boolean') invalid('"enabled" must be true or false');
  if (displayName !== undefined && (typeof displayName !== 'string' || displayName.trim() === '' || displayName.length > 100)) invalid('"displayName" must be a non-empty string of at most 100 characters');
  const ownership: Ownership[] = [];
  const ownsText: string[] = [];
  if (!Array.isArray(owns) || owns.length === 0 || owns.length > MAX_OWNS) invalid(`"owns" must be a non-empty list of at most ${MAX_OWNS} paths like "/help", "=/" or "/"`);
  else {
    for (const raw of owns) {
      const parsed = parseOwnership(raw);
      if (!parsed.ok) invalid(parsed.problem);
      else if (!ownsText.includes(parsed.text)) {
        ownership.push(parsed.ownership);
        ownsText.push(parsed.text);
      }
    }
  }
  const active = enabled !== false;
  let resolvedSettings: Record<string, unknown> | null = null;
  const resolvedCredentials: Record<string, string> = {};
  if (typeof pluginId !== 'string' || !PLUGIN_ID.test(pluginId)) invalid(`"plugin" must name a registered plugin (${PLUGIN_ID})`);
  if (settings !== undefined && !isRecord(settings)) invalid('"settings" must be an object');
  if (credentials !== undefined && !isRecord(credentials)) invalid('"credentials" must be an object of environment variable names');
  else if (isRecord(credentials)) {
    for (const [field, name] of Object.entries(credentials)) {
      const problem = typeof name !== 'string' || !ENV_NAME.test(name) ? `"credentials.${field}" must be an environment variable name (secrets never go in this file)` : credentialNameProblem(name, `"credentials.${field}"`);
      if (problem) invalid(problem);
      else resolvedCredentials[field] = name as string;
    }
  }
  if (pluginId === LOCAL_MARKDOWN_ID && (settings === undefined || isRecord(settings))) {
    // Bundled: resolved now with the plugin's schema and validateConfig (engine code, no package import).
    const resolved = resolveWith(bundledLocalMarkdown(), settings ?? {}, ctx.configDir);
    if (!resolved.ok) for (const message of resolved.problems) invalid(message);
    else resolvedSettings = resolved.settings;
    if (Object.keys(resolvedCredentials).length) invalid(`"credentials" are not used by plugin "${LOCAL_MARKDOWN_ID}" (it declares none)`);
  } else if (isRecord(settings) || settings === undefined) {
    resolvedSettings = isRecord(settings) ? structuredClone(settings) : {};
  }
  if (problems.length > before || resolvedSettings === null || typeof id !== 'string' || typeof pluginId !== 'string') return null;
  const sortedCredentials = Object.fromEntries(Object.entries(resolvedCredentials).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const base = { id, plugin: pluginId, owns: ownsText, enabled: active, configDir: ctx.configDir, settings: Object.freeze(resolvedSettings), credentials: Object.freeze(sortedCredentials), allowPrivateHosts: Object.freeze(allowPrivateHosts.sort()), ...(httpsPorts.length ? { httpsPorts: Object.freeze(httpsPorts.sort((a, b) => a - b)) } : {}), ...operatorLimits };
  const resolved = { ...base, displayName: typeof displayName === 'string' ? displayName : null, ownership, primary: id === PRIMARY_SOURCE_ID, bundled: pluginId === LOCAL_MARKDOWN_ID };
  if (!rules) return { ...resolved, configDigest: digestOf(base) };
  const readConfigDigest = digestOf(base);
  const configDigest = digestRecord({ schema: 'source-config-mappings/1', config: readConfigDigest, mappings: rules });
  return { ...resolved, mappings: Object.freeze(rules), configDigest, readConfigDigest };
}

// The bundled local-markdown plugin as the registry would load it (no deployment file needed).
function bundledLocalMarkdown(): Pick<RegisteredPlugin, 'id' | 'descriptor' | 'plugin'> {
  const plugin = createLocalMarkdown();
  return { id: LOCAL_MARKDOWN_ID, descriptor: plugin.descriptor, plugin };
}

// Settings checked by a plugin's schema, then its validateConfig (pure).
function resolveWith(registered: Pick<RegisteredPlugin, 'id' | 'descriptor' | 'plugin'>, settings: unknown, configDir: string): { ok: true; settings: Record<string, unknown> } | { ok: false; problems: string[] } {
  const checked = validateSettings(registered.descriptor.configSchema, settings, { configDir });
  if (!checked.ok) return { ok: false, problems: checked.diagnostics.map((d) => `settings: ${d.message}`) };
  let answer: unknown;
  try {
    answer = registered.plugin.validateConfig(Object.freeze(structuredClone(checked.value)));
  } catch (error) {
    answer = { ok: false, diagnostics: [{ field: 'settings', code: 'SOURCE_CONFIG_INVALID', message: `validateConfig failed (${error instanceof Error ? error.name : 'error'})` }] };
  }
  const validation = validateConfigValidation(answer);
  if (!validation.ok) return { ok: false, problems: [`plugin "${registered.id}" answered validateConfig incorrectly: ${validation.problem}`] };
  if (!validation.value.ok) return { ok: false, problems: validation.value.diagnostics.map((d) => `settings.${d.field}: ${d.code}: ${d.message}`) };
  return { ok: true, settings: checked.value };
}

/** A source resolved against an installed plugin: settings validated, credential references checked. */
export type PluginSource =
  | { ok: true; source: SourceConfig; registered: RegisteredPlugin; settings: Readonly<Record<string, unknown>> }
  | { ok: false; source: SourceConfig; code: 'SOURCE_PLUGIN_UNAVAILABLE' | 'SOURCE_CONFIG_INVALID'; message: string; problems: string[] };

/**
 * Resolves a source against the plugin registry (sync, check, sources, a
 * dashboard save): the plugin must be installed and compatible, its schema
 * and validateConfig accept the settings and the credential references name
 * declared fields. Never called on the delivery path.
 */
export function resolvePluginSource(source: SourceConfig, registry: PluginRegistry): PluginSource {
  const registered = registry.get(source.plugin);
  if (!registered) {
    const why = registry.unavailableReason(source.plugin) ?? `plugin "${source.plugin}" is not available`;
    return { ok: false, source, code: 'SOURCE_PLUGIN_UNAVAILABLE', message: why, problems: [why] };
  }
  const problems: string[] = [];
  let settings: Readonly<Record<string, unknown>> = source.settings;
  if (!source.bundled) {
    const resolved = resolveWith(registered, source.settings, source.configDir);
    if (resolved.ok) settings = Object.freeze(resolved.settings);
    else problems.push(...resolved.problems);
  }
  const fields = registered.descriptor.credentialSchema;
  for (const field of Object.keys(source.credentials)) {
    if (!fields.some((f) => f.name === field)) problems.push(`"credentials.${field}" is not a credential of plugin "${source.plugin}"${fields.length ? ` (it declares ${fields.map((f) => f.name).join(', ')})` : ' (it declares none)'}`);
  }
  for (const field of fields) if (field.required && source.credentials[field.name] === undefined) problems.push(`"credentials.${field.name}" is required by plugin "${source.plugin}" (${field.label})`);
  if (problems.length) return { ok: false, source, code: 'SOURCE_CONFIG_INVALID', message: `source "${source.id}": ${problems.join('; ')}`, problems };
  return { ok: true, source, registered, settings };
}

/**
 * Problems of a site's enabled sources against the registry (a dashboard save
 * of that site): only that site is checked, so a broken plugin used elsewhere
 * never blocks saving unrelated settings. Disabled sources may name an
 * uninstalled plugin (their ownership and retained snapshots stay).
 */
export function checkSourcesWithRegistry(sources: readonly SourceConfig[], registry: PluginRegistry): SourceProblem[] {
  const problems: SourceProblem[] = [];
  for (const source of sources) {
    if (!source.enabled) continue;
    const resolved = resolvePluginSource(source, registry);
    if (!resolved.ok) for (const message of resolved.problems) problems.push({ code: resolved.code, message: `source "${source.id}": ${message}` });
  }
  return problems;
}

/** Overlap problems between different sources' `owns` (order of the list never matters). */
export function ownershipProblems(sources: readonly Pick<SourceConfig, 'id' | 'ownership'>[]): SourceProblem[] {
  const problems: SourceProblem[] = [];
  for (const [i, a] of sources.entries()) {
    for (const b of sources.slice(i + 1)) {
      for (const x of a.ownership) {
        for (const y of b.ownership) {
          if (!overlaps(x, y)) continue;
          const whole = x.path === '/' && x.kind === 'prefix' ? a.id : y.path === '/' && y.kind === 'prefix' ? b.id : null;
          problems.push({
            code: 'SOURCE_OWNERSHIP_OVERLAP',
            message: `sources "${a.id}" (${show(x)}) and "${b.id}" (${show(y)}) both own the same pages${whole ? `; "${whole}" owns the whole site ("/"), so narrow it first (e.g. "=/" plus explicit prefixes)` : ''}`,
          });
        }
      }
    }
  }
  return problems;
}

/** The `sources` list of a site as written in the file. */
export function resolveSources(raw: unknown, ctx: { configDir: string }): SourcesResult {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, problems: [{ code: 'SOURCE_CONFIG_INVALID', message: '"sources" must be a non-empty list' }] };
  const problems: SourceProblem[] = [];
  const sources: SourceConfig[] = [];
  raw.forEach((entry: unknown, index) => {
    const source = resolveEntry(entry, index, ctx, problems);
    if (source) sources.push(source);
  });
  const seen = new Set<string>();
  for (const source of sources) {
    if (seen.has(source.id)) problems.push({ code: 'SOURCE_CONFIG_INVALID', message: `source id "${source.id}" is used twice` });
    seen.add(source.id);
  }
  problems.push(...ownershipProblems(sources));
  return problems.length ? { ok: false, problems } : { ok: true, sources };
}

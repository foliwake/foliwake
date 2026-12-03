// Plugin registry: the bundled `local-markdown`
// plugin, plugins the operator registers in the deployment file
// `foliwake.plugins.json`, and the informational catalog of planned providers.
//
// The deployment file is found through FOLIWAKE_PLUGINS, otherwise next to the
// engine's package.json (the engine ships one that selects every shipped
// connector); a missing default file means no extra plugins. An explicit file
// replaces the default list. Two entry forms:
// - {"shipped": "<id>"} deliberately selects a connector shipped with the
//   engine (SHIPPED_CONNECTORS): its package is resolved from the engine's own
//   installation, wherever the registry file lives;
// - {"package": "<name>"} is resolved with Node's node_modules lookup from the
//   registry file's directory (so the deployment's lockfile pins it) and never
//   falls back to a shipped copy: missing or broken is a problem.
// Packages are imported once. Validation reports an unknown file version, an
// invalid or ambiguous entry, an unresolvable package, missing exports, an
// invalid descriptor, apiVersion !== 1 or a duplicate plugin ID (also against
// bundled ones) as registry problems: the affected plugins are unavailable,
// nothing else is. A site only ever names a
// registered plugin ID.
//
// Every catalog ID that cannot back a source has exactly one state (owner
// review 2026-10-25): `unavailable` (a registry problem names it: a shipped
// connector that fails to load, a missing or broken package; the reason is the
// real problem with its remedy), `disabled` (a shipped connector the registry
// file does not select: "Disabled by configuration"), or `planned` (a provider
// nobody ships yet).
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { type Env, setting } from '@foliwake/release-formats/brand';
import * as cliPush from './cli-push/index.js';
import { PLUGIN_API_VERSION } from './plugin-api.js';
import { PLANNED_PLUGINS, SHIPPED_CATALOG, SHIPPED_CONNECTORS } from './registry-catalog.js';
import { ENGINE_PACKAGE, bundled, bundledPlugins, findPackageDir, isRecord, loadPackageDir } from './registry-packages.js';
import type { DisabledPlugin, PlannedPlugin, PluginRegistry, RegisteredPlugin, RegistryFault, RegistryProblem, UnavailablePlugin } from './registry-types.js';

export type {
  DisabledPlugin,
  LoadedPlugin,
  PlannedPlugin,
  PluginGroup,
  PluginOrigin,
  PluginRegistry,
  PluginState,
  RegisteredPlugin,
  RegistryFault,
  RegistryProblem,
  UnavailablePlugin,
} from './registry-types.js';
export { OPT_IN_CONNECTORS, PLANNED_PLUGINS, SHIPPED_CONNECTORS } from './registry-catalog.js';
export { SUPPORTED_EXPORTS, loadPackageDir } from './registry-packages.js';

export const REGISTRY_FILE_NAME = 'foliwake.plugins.json';
const ENGINE_DIR = path.dirname(ENGINE_PACKAGE);
const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

// `file`: the registry file that was read (null: none). `defaultFile`: where the
// engine's default file would be (named in the hint when there is no file).
// `extra`: unavailable entries no single problem names (an unusable registry file).
function makeRegistry(file: string | null, plugins: RegisteredPlugin[], problems: RegistryProblem[] = [], defaultFile: string | null = null, extra: UnavailablePlugin[] = []): PluginRegistry {
  const map = new Map(plugins.map((p) => [p.id, p]));
  const internal = new Map([[cliPush.CLI_PUSH_ID, bundled(cliPush, cliPush.CLI_PUSH_ID)]]);
  // One unavailable entry per plugin ID (or package) a problem names; installed IDs never.
  const unavailable: UnavailablePlugin[] = [...extra];
  for (const problem of problems) {
    const id = problem.pluginId ?? problem.package;
    if (!id || map.has(id) || unavailable.some((p) => p.id === id)) continue;
    const displayName = (Object.hasOwn(SHIPPED_CATALOG, id) ? SHIPPED_CATALOG[id]?.displayName : undefined) ?? problem.package ?? id;
    unavailable.push({ id, displayName, package: problem.package, origin: problem.origin ?? null, status: 'unavailable', code: problem.code, reason: problem.message, fault: problem.fault ?? 'package', registryFile: file });
  }
  const failed = (id: string): UnavailablePlugin | null => unavailable.find((p) => p.id === id) ?? null;
  const where = file ? `in ${file}` : `(no plugin registry file; the engine's default would be ${defaultFile ?? REGISTRY_FILE_NAME})`;
  const disabled: DisabledPlugin[] = Object.entries(SHIPPED_CONNECTORS)
    .filter(([id]) => !map.has(id) && !failed(id))
    .map(([id, name]) => {
      const facts = SHIPPED_CATALOG[id] ?? { displayName: id, group: 'git-and-custom' as const, summary: '' };
      return Object.freeze({
        id,
        displayName: facts.displayName,
        group: facts.group,
        package: name,
        origin: 'shipped' as const,
        status: 'disabled' as const,
        summary: facts.summary,
        reason: `Shipped with this engine but not selected ${where}. To enable it, add {"shipped": "${id}"} to the registry's "plugins" list and restart Foliwake.`,
      });
    });
  const plannedList = PLANNED_PLUGINS.filter((entry) => !map.has(entry.id) && !failed(entry.id));
  const plannedEntry = (id: string): PlannedPlugin | null => plannedList.find((entry) => entry.id === id) ?? null;
  const disabledEntry = (id: string): DisabledPlugin | null => disabled.find((entry) => entry.id === id) ?? null;
  return {
    file,
    apiVersion: PLUGIN_API_VERSION,
    plugins: map,
    planned: plannedList,
    disabled,
    unavailable,
    problems,
    get: (id) => map.get(id) ?? internal.get(id) ?? null,
    plannedEntry,
    disabledEntry,
    stateOf(id) {
      if (map.has(id) || internal.has(id)) return 'installed';
      if (failed(id)) return 'unavailable';
      if (disabledEntry(id)) return 'disabled';
      if (plannedEntry(id)) return 'planned';
      return 'unregistered';
    },
    unavailableReason(id) {
      if (map.has(id) || internal.has(id)) return null;
      const problem = failed(id);
      if (problem) return problem.origin === 'shipped' ? `plugin "${id}" is shipped with this engine but cannot be loaded: ${problem.reason}` : `plugin "${id}" is installed but cannot be used: ${problem.reason}`;
      const off = disabledEntry(id);
      if (off) return `plugin "${id}" (${off.displayName}) is disabled by configuration. ${off.reason}`;
      const entry = plannedEntry(id);
      if (entry) return `plugin "${id}" (${entry.displayName}) is planned, not installed. ${entry.reason}`;
      return `plugin "${id}" is not registered (registered: ${[...map.keys()].join(', ')})`;
    },
  };
}

/** The deployment registry file this environment names (or the default one). */
export function registryFileOf(env: Env = process.env, engineDir: string = ENGINE_DIR): { file: string; explicit: boolean } {
  const configured = setting('PLUGINS', env);
  if (configured) return { file: path.resolve(configured), explicit: true };
  return { file: path.join(engineDir, REGISTRY_FILE_NAME), explicit: false };
}

const errorCodeOf = (error: unknown): string => (isRecord(error) && typeof error.code === 'string' ? error.code : 'error');

// The remedy for a shipped connector that is present but cannot be used: the engine installation is at fault.
const SHIPPED_REMEDY = 'Reinstall the engine\'s dependencies (`pnpm install --frozen-lockfile` in a checkout, or rebuild the image), or fix the package; to run without this connector, remove the entry.';

async function readRegistry(file: string, explicit: boolean, engineDir: string): Promise<PluginRegistry> {
  const bundled = bundledPlugins();
  const problems: RegistryProblem[] = [];
  const defaultFile = path.join(engineDir, REGISTRY_FILE_NAME);
  const fileProblem = fileProblemOf(file, defaultFile, bundled);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    // A missing default file means "no extra plugins"; a named file must exist.
    if (!explicit && errorCodeOf(error) === 'ENOENT') return makeRegistry(null, bundled, [], defaultFile);
    return fileProblem(`cannot read the file (${errorCodeOf(error)})`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return fileProblem(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.plugins)) return fileProblem('the file must be {"version": 1, "plugins": [...]}; unknown file version or shape');
  for (const key of Object.keys(raw)) if (key !== 'version' && key !== 'plugins') problems.push({ code: 'SOURCE_PLUGIN_UNAVAILABLE', package: null, pluginId: null, message: `${file}: unknown key "${key}"`, origin: null });
  const dir = path.dirname(file);
  const shippedIds = Object.keys(SHIPPED_CONNECTORS);
  const entryShape = `must be {"package": "<npm package name>"} or {"shipped": ${shippedIds.map((id) => `"${id}"`).join(' | ')}}, with optional "limits": {"maxDownloadBytes", "maxDiskBytes"}`;
  // A loaded entry and how problems name it: the package, or `shipped "<id>"`.
  const candidates: Array<{ plugin: RegisteredPlugin; label: string }> = [];
  for (const [i, entry] of raw.plugins.entries()) {
    const where = `plugins[${i}]`;
    // Which entry form, and which plugin ID it was meant to register (a shipped ID, or the
    // shipped ID of a package entry naming a shipped package), so that ID shows this problem.
    let form: 'shipped' | 'package' | null = null;
    let meant: string | null = null;
    // The entry itself is checked first (its problems are fixed in the registry file); then the package.
    let fault: RegistryFault = 'registry-entry';
    const fail = (name: string | null, message: string, code: RegistryProblem['code'] = 'SOURCE_PLUGIN_UNAVAILABLE', pluginId: string | null = meant): void => {
      problems.push({ code, package: name, pluginId, message: `${where}${name ? ` (${name})` : ''}: ${message}`, origin: form, fault });
    };
    if (!isRecord(entry) || Object.keys(entry).some((k) => k !== 'package' && k !== 'shipped' && k !== 'limits')) {
      fail(null, entryShape);
      continue;
    }
    if (entry.package !== undefined && entry.shipped !== undefined) {
      fail(null, `names both "package" and "shipped"; choose one: {"shipped": id} for the connector shipped with the engine, {"package": name} for a package installed next to this file`);
      continue;
    }
    let name: string;
    let shipped: string | null = null;
    if (entry.shipped !== undefined) {
      const id = entry.shipped;
      const known = typeof id === 'string' && Object.hasOwn(SHIPPED_CONNECTORS, id) ? SHIPPED_CONNECTORS[id] : undefined;
      if (typeof id !== 'string' || !known) {
        fail(null, `unknown shipped connector ${JSON.stringify(id)} (shipped with this engine: ${shippedIds.join(', ')}); a custom plugin is registered with {"package": "<npm package name>"}`);
        continue;
      }
      shipped = id;
      name = known;
      form = 'shipped';
      meant = id;
    } else if (typeof entry.package === 'string' && PACKAGE_NAME.test(entry.package)) {
      name = entry.package;
      form = 'package';
      meant = shippedIds.find((id) => SHIPPED_CONNECTORS[id] === name) ?? null;
    } else {
      fail(null, entryShape);
      continue;
    }
    const label = shipped ? `shipped "${shipped}"` : name;
    const limits: { maxDownloadBytes?: number; maxDiskBytes?: number } = {};
    if (entry.limits !== undefined) {
      const raw = entry.limits;
      const valid = isRecord(raw) && Object.keys(raw).every((k) => k === 'maxDownloadBytes' || k === 'maxDiskBytes') && Object.values(raw).every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1);
      if (!valid) {
        fail(name, '"limits" must be {"maxDownloadBytes"?: bytes, "maxDiskBytes"?: bytes} with positive whole numbers');
        continue;
      }
      if (typeof raw.maxDownloadBytes === 'number') limits.maxDownloadBytes = raw.maxDownloadBytes;
      if (typeof raw.maxDiskBytes === 'number') limits.maxDiskBytes = raw.maxDiskBytes;
    }
    fault = 'package';
    // A shipped connector is the engine's own dependency; a package entry is the deployment's. Neither falls back to the other.
    const from = shipped ? engineDir : dir;
    const packageDir = await findPackageDir(name, from);
    if (!packageDir) {
      if (shipped) fail(name, `the connector shipped with this engine is missing: ${name} cannot be resolved from the engine directory ${from} (searched node_modules from there upwards). Reinstall the engine (pnpm install in a checkout, or rebuild the image), or remove the entry.`);
      else {
        const shippedAs = shippedIds.find((id) => SHIPPED_CONNECTORS[id] === name);
        const hint = shippedAs ? ` To use the connector shipped with the engine instead, write {"shipped": "${shippedAs}"}.` : '';
        fail(name, `cannot be resolved from ${dir}: no node_modules/${name} there or in a parent directory. Install it in the deployment next to this file (for example \`npm install ${name}\` in ${dir}), or remove the entry.${hint}`);
      }
      continue;
    }
    const loadedPackage = await loadPackageDir(packageDir, where);
    if (!loadedPackage.ok) {
      const code = loadedPackage.incompatible ? 'SOURCE_API_INCOMPATIBLE' : 'SOURCE_PLUGIN_UNAVAILABLE';
      // A shipped entry always names its own ID (whatever the broken package declares).
      if (shipped) fail(name, `the connector shipped with this engine cannot be loaded: ${loadedPackage.problem} (package directory ${packageDir}). ${SHIPPED_REMEDY}`, code, shipped);
      else fail(name, `${loadedPackage.problem} (package directory ${packageDir})`, code, loadedPackage.pluginId ?? meant);
      continue;
    }
    if (shipped && loadedPackage.plugin.id !== shipped) {
      fail(name, `the shipped connector "${shipped}" at ${packageDir} registers plugin id "${loadedPackage.plugin.id}"; the engine installation is inconsistent. ${SHIPPED_REMEDY}`, 'SOURCE_PLUGIN_UNAVAILABLE', shipped);
      continue;
    }
    const plugin: RegisteredPlugin = { ...loadedPackage.plugin, package: name, origin: shipped ? 'shipped' : 'package', ...(Object.keys(limits).length ? { limits } : {}) };
    candidates.push({ plugin, label });
  }
  const plugins = uniquePlugins(bundled, candidates, problems);
  return makeRegistry(file, plugins, problems, defaultFile);
}

// An unusable file selects nothing: the shipped connectors are unavailable with the file's problem, not "disabled".
function fileProblemOf(file: string, defaultFile: string, bundled: RegisteredPlugin[]): (message: string) => PluginRegistry {
  return (message: string): PluginRegistry => {
    const text = `${file}: ${message}`;
    const fileLevel: RegistryProblem = { code: 'SOURCE_PLUGIN_UNAVAILABLE', package: null, pluginId: null, message: text, origin: null, fault: 'registry-file' };
    const unavailable: UnavailablePlugin[] = Object.entries(SHIPPED_CONNECTORS).map(([id, name]) => ({
      id,
      displayName: SHIPPED_CATALOG[id]?.displayName ?? id,
      package: name,
      origin: 'shipped',
      status: 'unavailable',
      code: 'SOURCE_PLUGIN_UNAVAILABLE',
      reason: `the plugin registry file cannot be used, so no shipped connector was loaded: ${text}. Fix the file (or unset FOLIWAKE_PLUGINS to use the engine's default ${defaultFile}).`,
      fault: 'registry-file',
      registryFile: file,
    }));
    return makeRegistry(file, bundled, [fileLevel], defaultFile, unavailable);
  };
}

// Duplicate IDs: a package can never shadow a bundled plugin; two entries with one ID (shipped or package) are both refused.
function uniquePlugins(bundled: RegisteredPlugin[], candidates: Array<{ plugin: RegisteredPlugin; label: string }>, problems: RegistryProblem[]): RegisteredPlugin[] {
  const plugins = [...bundled];
  for (const candidate of candidates) {
    const { plugin, label } = candidate;
    const bundledOne = bundled.find((p) => p.id === plugin.id);
    const others = candidates.filter((c) => c !== candidate && c.plugin.id === plugin.id);
    if (bundledOne) {
      problems.push({ code: 'SOURCE_PLUGIN_UNAVAILABLE', package: plugin.package, pluginId: null, message: `${label}: plugin id "${plugin.id}" is already registered by the engine (bundled)`, origin: plugin.origin === 'shipped' ? 'shipped' : 'package', fault: 'registry-entry' });
    } else if (others.length) {
      const message = `${label}: plugin id "${plugin.id}" is also registered by ${others.map((o) => o.label).join(', ')}; neither is used`;
      // Two identical entries would print the same line twice.
      if (!problems.some((p) => p.message === message)) problems.push({ code: 'SOURCE_PLUGIN_UNAVAILABLE', package: plugin.package, pluginId: plugin.id, message, origin: plugin.origin === 'shipped' ? 'shipped' : 'package', fault: 'registry-entry' });
    } else plugins.push(plugin);
  }
  return plugins;
}

const loaded = new Map<string, Promise<PluginRegistry>>();

/**
 * The registry for this environment: loaded once per registry file and
 * process (installation and upgrades need a restart in v1). Never rejects for
 * a bad file or package: those are `problems`, and the affected plugin IDs
 * are unavailable. Only commands that use plugins call this; delivery
 * (serve, rollback, …) never does, so a broken package cannot stop it.
 */
export function loadRegistry({ env = process.env, engineDir = ENGINE_DIR }: { env?: Env; /** Test seam: the engine installation shipped connectors (and the default file) resolve from. */ engineDir?: string } = {}): Promise<PluginRegistry> {
  const root = path.resolve(engineDir);
  const { file, explicit } = registryFileOf(env, root);
  const key = `${explicit ? 'explicit' : 'default'}:${root}:${file}`;
  let pending = loaded.get(key);
  if (!pending) {
    pending = readRegistry(file, explicit, root);
    loaded.set(key, pending);
  }
  return pending;
}

/** Only the bundled plugins (no deployment file). */
export function bundledRegistry(): PluginRegistry {
  return makeRegistry(null, bundledPlugins(), [], path.join(ENGINE_DIR, REGISTRY_FILE_NAME));
}

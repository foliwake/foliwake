// Shapes of the plugin registry (registry.ts): registered, planned, disabled and unavailable plugins, problems.
import type { PLUGIN_API_VERSION, PluginDescriptor, SessionContext } from './plugin-api.js';

/**
 * Where a registered plugin comes from: built into the engine, a connector shipped with it, or a package the deployment
 * installed.
 */
export type PluginOrigin = 'bundled' | 'shipped' | 'package';

export type PluginGroup = 'local' | 'documents' | 'publishing' | 'structured' | 'git-and-custom';

/** A plugin that can back a source. */
export interface RegisteredPlugin {
  id: string;
  /** null for bundled plugins. */
  package: string | null;
  packageVersion: string;
  apiVersion: 1;
  normalizationVersion: string;
  bundled: boolean;
  /**
   * `shipped`: selected with {"shipped": id} and resolved from the engine's installation; `package`: resolved from the
   * registry file's directory.
   */
  origin: PluginOrigin;
  descriptor: PluginDescriptor;
  plugin: LoadedPlugin;
  /**
   * Operator limits for every source of this plugin (deployment file entry
   * `"limits"`); a source's `operator` limits take precedence.
   */
  limits?: { maxDownloadBytes?: number; maxDiskBytes?: number };
}

/**
 * A plugin as the engine calls it: the validated descriptor plus the plugin's
 * own functions, whose results are `unknown` until src/sources/validate.ts
 * (or the coordinator's session check) has narrowed them.
 */
export interface LoadedPlugin {
  descriptor: PluginDescriptor;
  validateConfig(settings: Readonly<Record<string, unknown>>): unknown;
  create(settings: Readonly<Record<string, unknown>>, ctx: SessionContext): Promise<unknown>;
}

/** An informational catalog entry: cannot be configured as a source. */
export interface PlannedPlugin {
  id: string;
  displayName: string;
  group: PluginGroup;
  status: 'planned';
  summary: string;
  reason: string;
}

/** A connector shipped with the engine that the registry file does not select ("Disabled by configuration"). */
export interface DisabledPlugin {
  id: string;
  displayName: string;
  group: PluginGroup;
  package: string;
  origin: 'shipped';
  status: 'disabled';
  summary: string;
  /** Why and how to enable it (names the registry file). */
  reason: string;
}

/** A catalog ID a registry problem names: it failed to load (or was refused) and cannot back a source. */
export interface UnavailablePlugin {
  id: string;
  displayName: string;
  package: string | null;
  /**
   * `shipped` for a {"shipped": id} entry, `package` for a {"package": name} entry, null when unknown (file-level
   * problem).
   */
  origin: Exclude<PluginOrigin, 'bundled'> | null;
  status: 'unavailable';
  code: RegistryProblem['code'];
  /** The registry problem: what failed and the remedy. */
  reason: string;
  /**
   * What the operator fixes: `registry-entry` — this plugin's entry in the registry file
   * (shape, "limits", duplicate ID); `registry-file` — the registry file itself; `package` —
   * the package (missing, cannot be loaded, incompatible).
   */
  fault: RegistryFault;
  /** The registry file that was read (null: none). */
  registryFile: string | null;
}

/** See UnavailablePlugin.fault. */
export type RegistryFault = 'registry-entry' | 'registry-file' | 'package';

/** The state of a plugin ID in a registry. */
export type PluginState = 'installed' | 'unavailable' | 'disabled' | 'planned' | 'unregistered';

export interface PluginRegistry {
  /** The deployment file that was read, or null when there is none. */
  file: string | null;
  apiVersion: typeof PLUGIN_API_VERSION;
  /** Bundled first, then the deployment file's order. */
  plugins: ReadonlyMap<string, RegisteredPlugin>;
  /** Planned providers whose ID no registered, unavailable or disabled plugin uses. */
  planned: readonly PlannedPlugin[];
  /** Shipped connectors the registry file does not select. */
  disabled: readonly DisabledPlugin[];
  /** Plugin IDs (or packages) a registry problem names, one entry each, in problem order. */
  unavailable: readonly UnavailablePlugin[];
  /** Problems of the deployment file and its packages (empty when everything loaded). */
  problems: readonly RegistryProblem[];
  get(id: string): RegisteredPlugin | null;
  plannedEntry(id: string): PlannedPlugin | null;
  disabledEntry(id: string): DisabledPlugin | null;
  /** installed / unavailable (a problem names it) / disabled (shipped, not selected) / planned / unregistered. */
  stateOf(id: string): PluginState;
  /**
   * Why `id` cannot back a source (failed to load, disabled by configuration, planned, not registered), or null when it
   * can.
   */
  unavailableReason(id: string): string | null;
}

/** One problem of the deployment registry; the plugin it concerns is unavailable. */
export interface RegistryProblem {
  code: 'SOURCE_PLUGIN_UNAVAILABLE' | 'SOURCE_API_INCOMPATIBLE';
  package: string | null;
  pluginId: string | null;
  message: string;
  /** The entry form the problem concerns (`shipped` / `package`), null for a file-level problem. */
  origin?: Exclude<PluginOrigin, 'bundled'> | null;
  /** What the operator fixes (default `package`). */
  fault?: RegistryFault;
}

// API types: source plugins. Re-exported by ../types.ts.

import type { ObjectSchema } from '../../forms/schema';

// ------------------------------------------------------------------ plugins

/** Contract §3 capabilities (src/sources/plugin-api.ts PluginDescriptor.capabilities). */
export interface PluginCapabilities {
  readMode: 'immutable-revision' | 'observed-current';
  media: boolean;
  originKinds: string[];
  preservesLayout: boolean;
}

/** Help of a descriptor. Q4: `help.summary` is not rendered (free text outside the schema vocabulary). */
export interface PluginHelp {
  links: { label: string; url: string }[];
  supported: string[];
  unsupported: string[];
}

/** One credential field of a plugin: its value in the file is an environment-variable NAME. */
export interface CredentialFieldSpec {
  name: string;
  label: string;
  required: boolean;
  description: string;
}

/**
 * Where a plugin comes from (contract §2.1): built into the engine, a
 * connector shipped with it ({"shipped": id}), or a package the deployment
 * installed ({"package": name}).
 */
export type PluginOrigin = 'bundled' | 'shipped' | 'package';

/** A registered plugin (`GET /api/plugins`, Q4 working answer). */
export interface PluginDescriptor {
  id: string;
  displayName: string;
  /** npm package; null for bundled plugins. */
  package: string | null;
  bundled: boolean;
  origin: PluginOrigin;
  packageVersion: string;
  apiVersion: number;
  normalizationVersion: string;
  configSchema: ObjectSchema;
  credentialSchema: CredentialFieldSpec[];
  capabilities: PluginCapabilities;
  help?: PluginHelp;
  status: 'installed';
}

/**
 * A plugin the registry refused (a shipped connector that fails to load, a
 * package that is missing, invalid or incompatible, a duplicate ID): no
 * schema. `reason` is the real problem with its remedy.
 */
export interface UnavailablePlugin {
  id: string;
  displayName: string;
  package: string | null;
  /** The registry entry form; null for a file-level problem. */
  origin: Exclude<PluginOrigin, 'bundled'> | null;
  status: 'unavailable';
  code?: string;
  reason: string;
  /**
   * What the operator fixes: the plugin's registry entry, the registry file, or the package. Absent from older servers.
   */
  fault?: 'registry-entry' | 'registry-file' | 'package';
  /** The plugin registry file the server read (null: none). Absent from older servers. */
  registryFile?: string | null;
}

/** A connector shipped with the engine that the registry file does not select ("Disabled by configuration"). */
export interface DisabledPlugin {
  id: string;
  displayName: string;
  package: string;
  origin: 'shipped';
  group?: string;
  status: 'disabled';
  /** How to enable it: add {"shipped": id} to the registry file. */
  reason: string;
}

export type PluginEntry = PluginDescriptor | UnavailablePlugin | DisabledPlugin;

/** Planned catalog entry (§3 "status: planned, reason"). */
export interface PlannedPlugin {
  id: string;
  displayName: string;
  group?: string;
  status: 'planned';
  reason: string;
}

/** `GET /api/plugins`: `{ plugins, planned, problems }` (Q4 working answer, pending owner confirmation). */
export interface PluginRegistryView {
  plugins: PluginEntry[];
  planned: PlannedPlugin[];
  /** Registry problems (unreadable registry file, broken packages); the page keeps working. */
  problems?: string[];
}

export const isInstalled = (p: PluginEntry | undefined): p is PluginDescriptor => p?.status === 'installed';

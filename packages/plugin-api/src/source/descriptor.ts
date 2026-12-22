// What a content-source plugin says about itself before it runs (contract §3): its identity,
// its settings and credentials, what it can do, and its help text. The engine reads the
// descriptor without creating a session and checks it with its own validator.
import type { ObjectSchema } from './schema.js';

/** The plugin API version this package describes (`PluginDescriptor.apiVersion`). */
export type PluginApiVersion = 1;

export interface PluginDescriptor {
  /** `^[a-z][a-z0-9-]{1,39}$` */
  id: string;
  displayName: string;
  /** Filled by the registry from package.json for packages. */
  packageVersion: string;
  apiVersion: PluginApiVersion;
  /** Changes when normalized output changes. */
  normalizationVersion: string;
  configSchema: ObjectSchema;
  credentialSchema: CredentialField[];
  capabilities: PluginCapabilities;
  help: PluginHelp;
}

/** What the plugin can do (contract §3). */
export type PluginCapabilities = {
  readMode: 'immutable-revision' | 'observed-current';
  media: boolean;
  originKinds: Array<'file' | 'element'>;
  /** Documents keep their source-relative paths (Markdown sources). */
  preservesLayout: boolean;
  /**
   * Optional 1–8 (default 1): readPage/readMedia operations of one scan the engine may run at once
   * (contract §6).
   */
  concurrentReads?: number;
  /** Optional: the authoring dialects the plugin's Markdown can carry (`blocks-v3`: `---` slides and `:::` blocks). */
  dialects?: string[];
  /**
   * Optional: beginScan({ kind: 'items' }) can list the named items without listing the whole source
   * (ScanHandle.listed).
   */
  scopedListing?: boolean;
  /** Optional (2026-12-21): the session reads Sheet tabs a site's collections name (`readTable`). */
  tables?: boolean;
};

/** The help an operator sees when choosing and configuring the plugin. */
export type PluginHelp = {
  summary: string;
  links: Array<{ label: string; url: string }>;
  supported: string[];
  unsupported: string[];
};

export interface CredentialField {
  name: string;
  label: string;
  required: boolean;
  description: string;
}

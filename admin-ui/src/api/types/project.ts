// API types: the project and its sites. Re-exported by ../types.ts.

import type { AddressDefaults, SiteAddresses } from './addresses';

// ------------------------------------------------------------------ project

/** `sites[i].storage` as written in the config file (src/sites/config.ts RawSiteStorage). */
export interface RawSiteStorage {
  endpoint: string;
  bucket: string;
  region?: string;
  accessKeyEnv?: string;
  secretKeyEnv?: string;
}

/**
 * Operator-only settings of a source (see the content-source plugins contract). Never editable through ordinary source editing: the server keeps
 * them byte-for-byte and refuses a request that changes them.
 */
export interface OperatorSettings {
  allowPrivateHosts?: string[];
  httpsPorts?: number[];
  maxDownloadBytes?: number;
  maxDiskBytes?: number;
  [unknownKey: string]: unknown;
}

/** One entry of a site's `sources` list as written in the file (Q2: `owns` is a list). */
export interface RawSourceConfig {
  id: string;
  plugin: string;
  displayName?: string;
  /** `/x` prefix, `=/x` exact path, `/` whole site. */
  owns: string[];
  enabled?: boolean;
  settings?: Record<string, unknown>;
  /** Credential field → environment-variable NAME. */
  credentials?: Record<string, string>;
  operator?: OperatorSettings;
  [unknownKey: string]: unknown;
}

/** One entry of `sites` as written in the file (src/sites/config.ts RawSiteConfig + `sources`). */
export interface RawSiteConfig {
  id: string;
  code: { root: string; repository?: string | null; defaultBranch?: string };
  sources?: RawSourceConfig[];
  storage: RawSiteStorage;
  stateDir: string;
  /** Explicit live hosts; with installation `addresses`, absent = managed `<id>.<liveDomain>`. */
  liveHosts?: string[];
  /** Extra live hosts after the managed one (managed live only). */
  liveAliases?: string[];
  /** Explicit preview host; with installation `addresses`, absent = managed `<id>.<previewDomain>`. */
  previewBaseHost?: string;
  /** `<branch>--<site>.<domain>` branch hosts: a domain, null = off, absent = managed (preview domain) or none. */
  branchHostDomain?: string | null;
  previewTokenEnv?: string;
  cache?: { purgeTokenEnv?: string };
  /** Public base address of the preview: origin only (review links). */
  previewUrl?: string;
  /** Public base address of live: origin only. */
  liveUrl?: string;
  /**
   * Who resizes images (src/media/resize.ts): absent = Foliwake; `cdn` needs the https media origin. `loading`: lazy
   * (default) or eager content images.
   */
  media?: { resize?: 'engine' | 'cdn'; cdnBase?: string; loading?: 'lazy' | 'eager' };
  /**
   * New frontend code from the production deploy: `auto` (absent) releases it when its checks pass, `manual` waits for
   * Release.
   */
  codeRelease?: 'auto' | 'manual';
  [unknownKey: string]: unknown;
}

/** Top-level `listeners` (src/sites/config.ts RawProjectConfig). */
export interface Listeners {
  livePort?: number;
  previewPort?: number;
}

/** `SiteSummary` fields are not listed in §3; this is the minimum the site picker needs. */
export interface SiteSummary {
  id: string;
  liveHosts?: string[];
  previewBaseHost?: string;
  /** `<normalized endpoint>/<bucket>` */
  storageTarget?: string;
  /** Resolved addresses (real server). */
  addresses?: SiteAddresses;
  /** §3: present instead of the other facts when resolving this site failed. */
  problem?: SiteProblem;
}

/** Why resolving a site failed (`SiteSummary.problem`, `SiteView.problem`); the author problem is `Problem`. */
export interface SiteProblem {
  code: string;
  message: string;
}

/** `GET /api/project`. */
export interface ProjectView {
  configFile: string;
  /** `sha256:` of the file's bytes; null when the file does not exist yet (`--create`). */
  revision: string | null;
  exists: boolean;
  listeners: Listeners;
  cacheUrl: string;
  /** Installation-level managed address defaults (top-level `addresses`); null/absent: none. */
  addresses?: AddressDefaults | null;
  sites: SiteSummary[];
  /** Problems of the file that belong to no single site (real server; absent in the fixture API). */
  problems?: string[];
  /** The server creates sites (`provisioning`): `foliwake create … --create-site` works against it. */
  createsSites?: boolean;
  /**
   * What this server supports (real server; absent in the fixture API = everything).
   * `sourceIntegration: false`: no plugin registry, no source checks, no
   * plugin-source editing.
   */
  features?: { sourceIntegration: boolean; reason?: string };
}

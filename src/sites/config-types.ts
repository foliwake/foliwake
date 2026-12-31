// The shape of the project configuration file and of a resolved site (config.ts): the ID and name
// rules, the raw file types, the resolved Site and ProjectConfig, and ConfigError.

import { BRAND } from '@foliwake/release-formats/brand';
import type { CloudflarePlan, PublishConfig, StoreConfig } from '../shared/config.js';
import type { SourceConfig } from '../sources/config.js';
import type { OperationDetailSetting } from '../operations/detail-removal/retention.js';
import type { SnapshotSetting } from '../sources/snapshot-retention.js';
import { type AddressDefaults, type ResolvedSiteAddresses, HOST_PATTERN } from './addresses.js';
import type { CodeReleaseMode } from './code-release.js';
import type { RawMediaSetting } from '../media/resize.js';
import type { LoadedSiteStore } from './store/open.js';
import type { RawCacheProvider } from './cache-providers.js';
import type { RawDataSetting, RawFilesSetting } from './file-settings.js';
import type { DataSettings } from '../files/kinds.js';
import type { FileCeilings } from '../files/size-limits.js';
import type { RawInstallationFiles } from './file-limits.js';
import type { DeliveryCeiling } from './delivery-ceiling.js';

export const CONFIG_FILE_NAME = `${BRAND.command}.config.json`;

/** Site IDs (exported for the admin setup rules, src/sites/site-id.ts; this is the one definition). */
export const SITE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Organisation IDs (`sites[i].org`): the same form as site IDs. */
export const ORG_ID = SITE_ID;
/** Environment-variable names: the only credential form the file (and an admin setup draft) may hold. */
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
// Lowercase DNS names (letters, digits, hyphens) or an IPv4 literal; no ports.
export const HOST = HOST_PATTERN;

// ---------------------------------------------------------------- file shape

/** `sites[i].storage` as written in the file (secrets are never in it, only variable names). */
export interface RawSiteStorage {
  /** Checked by parsing it as a URL (see validateShape). */
  endpoint: string;
  bucket: string;
  /** Not validated by the configuration rules. */
  region?: string;
  accessKeyEnv?: string;
  secretKeyEnv?: string;
}

/** One entry of a site's `sources` as written in the file (src/sources/config.ts validates it). */
export interface RawSourceConfig {
  id: string;
  plugin: string;
  owns: string[];
  settings?: unknown;
  credentials?: Record<string, string>;
  displayName?: string;
  enabled?: boolean;
}

/**
 * One entry of `sites` as written in the file; relative paths are relative to
 * the file.
 */
export interface RawSiteConfig {
  id: string;
  /** The organisation the site belongs to; absent = the default organisation (src/core/context.ts). */
  org?: string;
  code: {
    root: string;
    repository?: string | null;
    defaultBranch?: string;
    deployBranch?: string;
    buildPrefix?: string;
  };
  sources: RawSourceConfig[];
  /** Absent: a local project entry (src/sites/local-project.ts), which has no bucket. */
  storage?: RawSiteStorage;
  stateDir: string;
  /**
   * Explicit live hosts. Required without installation `addresses`; with them,
   * absent = managed `<id>.<liveDomain>` (src/sites/addresses.ts).
   */
  liveHosts?: string[];
  /** Extra live hosts after the managed live host (managed live only). */
  liveAliases?: string[];
  /** Explicit preview base host; with installation `addresses`, absent = managed `<id>.<previewDomain>`. */
  previewBaseHost?: string;
  previewTokenEnv?: string;
  /**
   * `provider: cloudflare` needs both variables and purges a Worker's cache; otherwise Varnish.
   * `providers` lists them instead, when every publication has to purge more than one.
   */
  cache?: {
    provider?: 'cloudflare';
    purgeTokenEnv?: string;
    zoneIdEnv?: string;
    plan?: CloudflarePlan;
    /** With `provider: cloudflare`: the MAX_ASSET_BYTES of the Worker (delivery-ceiling.ts); absent: its default. */
    maxAssetBytes?: number;
    providers?: RawCacheProvider[];
  };
  /** Public base address of the preview (origin only; review links of the dashboard, src/sites/urls.ts). */
  previewUrl?: string;
  /** Public base address of live (origin only). */
  liveUrl?: string;
  /**
   * Hosted frontend branch previews: also serve this site's branches on
   * `<branch>--<site id>.<branchHostDomain>` (preview listener; explicit opt-in).
   * With a managed preview it defaults to `addresses.previewDomain`; `null`
   * turns site-qualified branch hosts off.
   */
  branchHostDomain?: string | null;
  /**
   * Query index sitemap: the canonical
   * `https://` origin of the sitemap's URLs. Absent: no sitemap is built.
   */
  sitemap?: { origin: string };
  /** Who resizes images and how they load (src/media/resize.ts); absent = the engine, lazy. */
  media?: RawMediaSetting;
  /** What a production deploy does with new code (src/sites/code-release.ts); absent = `auto`. */
  codeRelease?: CodeReleaseMode;
  /** Data files on this site (src/sites/file-settings.ts); absent = none, the site is unchanged. */
  files?: RawFilesSetting;
  /** The older name of `files` (an alias; `allow` lists extensions). */
  data?: RawDataSetting;
  /** `{}`: the sync reads the tables of the site's collections (structured-content.md §5.5); absent: off. */
  collections?: Record<string, never>;
  /** The folder of draft pictures (src/sites/draft-pictures-dir.ts); absent = `.foliwake/drafts` of the code root. */
  draftPicturesDir?: string;
  /** How long source snapshots stay on the server (src/sources/snapshot-retention.ts); absent = its defaults. */
  snapshots?: SnapshotSetting;
  /** How long old operations keep their lists (src/operations/detail-removal/retention.ts); absent = its default. */
  operationDetails?: OperationDetailSetting;
}

/** A site entry with its effective addresses filled in (what the registry rules and the runtime use). */
export type EffectiveSiteConfig = RawSiteConfig & {
  liveHosts: string[];
  previewBaseHost: string;
  branchHostDomain?: string;
};

/** The project configuration file (`foliwake.config.json`) once validateShape() accepted it. */
export interface RawProjectConfig {
  version: 1;
  sites: RawSiteConfig[];
  listeners?: { livePort?: number; previewPort?: number };
  cache?: { url: string };
  /** Installation-level ceilings of data file sizes (src/sites/file-limits.ts). */
  files?: RawInstallationFiles;
  /** Installation-level managed address defaults (src/sites/addresses.ts). */
  addresses?: { liveDomain: string; previewDomain: string; scheme?: 'https' | 'http' };
}

// ---------------------------------------------------------------- resolved

/** A site's bucket settings; a credential is null when its configured variable is not set. */
export interface SiteStoreConfig extends Omit<StoreConfig, 'accessKeyId' | 'secretAccessKey'> {
  accessKeyId: string | null;
  secretAccessKey: string | null;
}

/**
 * One configured site, resolved: absolute paths, the storage target, the
 * credentials read from the environment (missing ones listed in
 * `missingCredentials`) and the listener settings of the project. Only
 * loadProjectConfig() builds it.
 */
export interface Site extends Omit<PublishConfig, 'store'> {
  id: string;
  /** `org` of the file; absent = the default organisation (src/core/context.ts). */
  org?: string;
  configFile: string;
  /** Directory of the configuration file (relative paths resolve against it). */
  configDir: string;
  codeRoot: string;
  /**
   * The folder of a site with one `local-markdown` source. For any other site it is
   * `<stateDir>/sources`, never read as content: commands resolve their
   * content root with resolveContentRoot() (src/sources/snapshots.ts).
   */
  contentRoot: string;
  /** The site's content sources, without those taken out of it for good (src/sites/retired-sources.ts). */
  sources: SourceConfig[];
  /** The IDs of the sources taken out for good, in the settings or not: none is used again. Absent: none. */
  retired?: readonly string[];
  /** Repository URL the checkout's `origin` must name; null for a local-only site. */
  repository: string | null;
  /** The branch of `repository` whose commits `code deploy --rev <sha>` may release (`code.deployBranch`). */
  deployBranch: string;
  /** Built sites: `branch update <b> --rev <sha>` also takes commits of `<buildPrefix><b>`; null: none. */
  buildPrefix: string | null;
  liveHosts: string[];
  previewBaseHost: string;
  /** Every preview base host of the project (for the author preview address check, src/sites/urls.ts). */
  previewBaseHosts: string[];
  /** Null for a local project entry (no `storage`): assertCredentials() refuses it. */
  store: SiteStoreConfig | null;
  /** `<normalized endpoint>/<bucket>`; null without storage. */
  storageTarget: string | null;
  /** Configured credential variables that are not set. */
  missingCredentials: string[];
  /**
   * The variables the storage keys are read from (its own `accessKeyEnv`/`secretKeyEnv`, else the engine's
   * defaults): resolved again where a value must be current, as P6 of collections does. Absent: none.
   */
  storageKeyEnvs?: string[];
  previewTokenEnv: string | null;
  /** Public base addresses (origin only) for review links; null when not configured. */
  previewUrl: string | null;
  liveUrl: string | null;
  /** `<branch>--<site>.<branchHostDomain>` branch preview hosts; null when not enabled. */
  branchHostDomain: string | null;
  /** The resolved addresses with their origin (managed / custom); the fields above hold the same effective values. */
  addresses: ResolvedSiteAddresses;
  /** `sitemap.origin`, normalised (query-index.md §3); null: no sitemap. */
  sitemapOrigin: string | null;
  codeRelease: CodeReleaseMode;
  /** The site's `files` setting (src/sites/file-settings.ts); absent: data files are off (the key is not set). */
  data?: DataSettings;
  /** The installation's file ceilings (its top-level `files`); absent: it names none (the registry's). */
  fileCeilings?: FileCeilings;
  /** The largest file that what delivers the site can send (delivery-ceiling.ts); absent: any. */
  deliveryCeiling?: DeliveryCeiling;
  /** True with the site setting `collections`: syncs read the tables of its collections. Absent: off. */
  collections?: true;
  /** The folder that the setting `draftPicturesDir` names, absolute; absent: the usual place. */
  draftPicturesDir?: string;
  /** The setting `snapshots` as written; absent: the defaults. */
  snapshots?: SnapshotSetting;
  /** The setting `operationDetails` as written; absent: the default. */
  operationDetails?: OperationDetailSetting;
}

/** A Site with storage whose credentials are all present (selectSite(), assertCredentials()). */
export type CredentialedSite = Site & { store: StoreConfig; storageTarget: string };

/** The validated project registry. */
export interface ProjectConfig {
  file: string;
  dir: string;
  version: 1;
  livePort: number;
  previewPort: number;
  cacheUrl: string;
  /** Installation-level managed address defaults; null: every site configures its own addresses. */
  addresses: AddressDefaults | null;
  sites: Map<string, Site>;
  /**
   * Where the sites come from on a server that keeps them in a database (src/sites/stored-project.ts); null: the file
   * lists them.
   */
  siteStore: LoadedSiteStore | null;
  /** The store revision the sites were read at (null without a store): a service compares it to see a change. */
  sitesRevision: number | null;
}

// Listener settings shared by every site of the file.
export interface TopLevel {
  file: string;
  livePort: number;
  previewPort: number;
  /** The one port browsers reach live and preview on (`foliwake server`); null: the listener ports. */
  sitePort: number | null;
  cacheUrl: string;
  /** Every site's preview base host (the shared preview listener routes among them). */
  previewBaseHosts: string[];
  /** The installation's ceilings of data file sizes (its top-level `files`, src/sites/file-limits.ts). */
  fileCeilings: FileCeilings;
}

export class ConfigError extends Error {
  declare readonly problems: string[];

  constructor(file: string, problems: string[]) {
    super(
      `${file}: ${problems.length} problem(s) in the project configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`,
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * The site was named with nothing in it, as an unset variable in `--site "$SITE"` does: never the same as not naming
 * one, which means the only site.
 */
export class EmptySiteError extends Error {
  readonly code = 'SITE_ID_EMPTY';

  constructor() {
    super('The site is empty. Name it, or leave --site out when there is only one.');
    this.name = 'EmptySiteError';
  }
}

/** Refuses a blank site id; an absent one passes. */
export function refuseEmptySite(siteId: string | null | undefined): void {
  if (typeof siteId === 'string' && siteId.trim() === '') throw new EmptySiteError();
}

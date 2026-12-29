// What a client gives a caller: its sites and how to read them. Settings, not
// operation input, so these may hold what an answer must not.
import type { DatabaseSync } from 'node:sqlite';

import type { AssetLink } from '../catalog/index.js';
import type { People } from './people/port.js';
import type { CredentialProvider } from '../credentials/provider.js';
import type { BranchManager } from '../branches/index.js';
import type { Publisher, PublishIntent, PublishProgress } from '../publish/index.js';
import type { AddressDefaults } from '../sites/addresses.js';
import type { LocalStoragePlace } from '../sites/storage-target.js';
import type { StorageInspector } from '../inspect/storage-graph.js';
import type { Site } from '../sites/config.js';
import type { ContentOperationOutcome, ContentOperationRequest } from '../operations/content-operation.js';
import type { JsonObject, SiteRemoveResult, SiteRevision, StoredSite } from '../sites/store/types.js';

/** Values of a site that must not appear in anything core answers. */
export interface SitePrivateValues {
  codeRoot?: string | undefined;
  stateDir?: string | undefined;
  /** Other folders of the site: its content folder and source roots. */
  roots?: readonly string[] | undefined;
  /** The bucket, the storage address, credential values. */
  words: ReadonlyArray<string | null | undefined>;
}

export interface CoreSite {
  id: string;
  /** Absent: the default organisation. */
  org?: string | undefined;
  privateValues: SitePrivateValues;
}

/** The checkout an operation has the lock of: its publisher captures from it, whatever the settings say by then. */
export type KeptCheckout = Pick<Site, 'codeRoot' | 'repository'>;

export const keptCheckoutOf = (site: KeptCheckout | undefined): Partial<KeptCheckout> =>
  site === undefined ? {} : { codeRoot: site.codeRoot, repository: site.repository };

export interface PublisherOpening {
  linkIntent?: (db: DatabaseSync, intent: PublishIntent) => void;
  onProgress?: (event: PublishProgress) => void;
  initialize?: boolean;
  checkout?: KeptCheckout;
}

export interface CoreRuntime {
  sites(): Promise<readonly CoreSite[]>;
  /** Detail an answer must not hold, for whoever runs this runtime (the CLI's `--debug`). May hold secrets. */
  logDetail(detail: string): void;
  /** The resolved settings of a site `sites()` listed; core keeps them out of its answers. */
  siteSettings(siteId: string): Promise<Site>;
  /**
   * The answers stay on this computer (the CLI's local runtime, `foliwake page check` in a project folder): the
   * page checks' free text keeps page and file paths; credential values and the bucket are still hidden. Absent
   * or false for a runtime that answers over HTTP.
   */
  answersStayLocal?: boolean;
  /**
   * The server that answers about the media catalog items a local project's pages name: the one its folder is linked
   * to (src/cli/asset-link.ts). Absent for a runtime that answers over HTTP: nobody is asked for a site without storage.
   */
  assetLink?(site: Site): Promise<AssetLink>;
  /** Reads storage graphs (`sites.storageGraph`); absent: the one of this process. */
  inspector?: StorageInspector;
  /** The workspace: a folder that replaces the sites' content sources for this run, or null. Never part of a request. */
  contentFolder: string | null;
  /**
   * What `sites.status` reads; core closes it. Opening a publisher initialises its
   * local state database on a fresh state directory.
   */
  openStatusReader(siteId: string): Promise<Pick<Publisher, 'status' | 'previewVersion' | 'close'>>;
  /**
   * A publisher for a write to this site, its store binding checked; core closes it. It reads no
   * content. `linkIntent` runs in the transaction that inserts each new intent, on its connection.
   */
  openPublisher(siteId: string, options: PublisherOpening): Promise<Publisher>;
  /** The settings read again now (a sync checks its source's before it selects); null when they do not load. */
  freshSiteSettings(siteId: string): Promise<Site | null>;
  /** The branch manager of this site, its binding checked; core closes it. */
  openBranches(siteId: string): Promise<Pick<BranchManager, 'recover' | 'resolve' | 'close'>>;
  /**
   * Preview or publish of the site's pinned sources, as the CLI and the admin run them
   * (src/operations/content-operation.ts); absent: this runtime does not run them through core.
   */
  runContent?(siteId: string, request: ContentOperationRequest): Promise<ContentOperationOutcome>;
  /** What `runContent` is for; absent: all of it. */
  contentKinds?: readonly ContentKind[];
  /** Where `sites.create` registers sites; absent: this runtime cannot create sites. */
  siteRegistry?: SiteRegistry;
  /** The stored site entries of a server that keeps its sites in a database; absent: a file lists them. */
  siteEntries?: SiteEntries;
  /** The server's accounts: members, invitations, CLI keys; absent: no accounts here. */
  people?: People;
  /** Resolves credential names to values (src/credentials/provider.ts); absent: the resolver of this process. */
  credentials?: CredentialProvider;
  /** The entries of sites a project file lists, read and replaced whole (`sources.add`); absent: none here. */
  siteEntryFile?: SiteEntryFile;
  /** The installation's managed address domains (top-level `addresses`); absent or null: none. */
  addressDefaults?(): Promise<AddressDefaults | null>;
  /**
   * The settings this site would have with this entry: validated with every other site by the loader, keys
   * resolved as for any site (a named variable that is not set is in `missingCredentials`). ConfigError when
   * the rules refuse it. Absent: this runtime cannot move a site's storage.
   */
  candidateSiteSettings?(siteId: string, entry: JsonObject): Promise<Site>;
  /** Where this site's storage on this server's disk goes (endpoint and folder name); null: no local storage. */
  localStorageHome?(siteId: string): Promise<LocalStoragePlace | null>;
}

/**
 * One site's entry in a project file (src/operations/site-entry-file.ts). `write` checks the whole file
 * with the loader and refuses (SiteEntryConflict) when the file is no longer at `expectRevision`.
 */
export interface SiteEntryFile {
  read(siteId: string): Promise<{ entry: JsonObject; revision: string } | null>;
  write(
    siteId: string,
    entry: JsonObject,
    options: { expectRevision: string; actor: string },
  ): Promise<{ revision: string }>;
}

/**
 * The server's list of sites, for `sites.create`: the site database on a
 * server, the project file of a local project (src/operations/site-registry.ts). Errors are ProvisioningError.
 */
export interface SiteRegistry {
  /** Whether this server creates sites (it has a `provisioning` template). */
  enabled(): Promise<boolean>;
  /** Whether the template lets `sites.create` create a missing bucket. */
  createsBuckets(): Promise<boolean>;
  /** The entry the template makes for this site (what `register` would add). */
  entryFor(request: { site: string; org: string; repository: string | null }): Promise<Record<string, unknown>>;
  /** The entry of a registered site as written, or null. */
  registered(siteId: string): Promise<Record<string, unknown> | null>;
  /**
   * Adds the entry, validated with every other site; then sites() lists it. `claim` runs with the
   * site's resolved folders before the site is written: it checks they are free and marks them
   * (src/operations/site-creation.ts claimFolders), so a crash in between leaves a mark a retry knows; it
   * answers the mark's token. Registrations of one site id run one at a time (claim, write, release).
   */
  register(
    entry: Record<string, unknown>,
    claim: (folders: { stateDir: string; codeRoot: string }) => Promise<string>,
    actor?: string,
  ): Promise<void>;
}

/**
 * The site database as core uses it. `update` validates the whole
 * registry and writes only at `expectRevision` (src/sites/site-writes.ts); SiteWriteError otherwise.
 */
export interface SiteEntries {
  /** False when this configuration lists its sites in its file (the other methods are then not called). */
  available(): Promise<boolean>;
  get(siteId: string): Promise<StoredSite | null>;
  update(
    siteId: string,
    entry: JsonObject,
    options: { expectRevision: number; actor: string },
  ): Promise<{ revision: number }>;
  history(siteId: string, limit: number): Promise<SiteRevision[]>;
  /** Removes the site's entry (`sites.delete`); absent: this runtime cannot remove sites. */
  remove?(
    siteId: string,
    options: { expectRevision: number; actor: string; details: JsonObject },
  ): Promise<SiteRemoveResult>;
}

/** `pushed-code`: a preview that brings its code, which can make the first live release of a site. */
export type ContentKind = ContentOperationRequest['kind'] | 'pushed-code';

/** Whether this runtime makes them through core. */
export const runsContent = (runtime: CoreRuntime, kind: ContentKind): boolean =>
  runtime.runContent !== undefined && (runtime.contentKinds?.includes(kind) ?? true);

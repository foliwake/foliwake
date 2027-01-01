// What a sync of a configured site is told about collections (docs/contracts/structured-content.md §5.5): nothing
// without the site setting `collections`; with it, a reader of the live, waiting and (for `sync --code`) prepared
// code's collections and a writer of derived versions, both on the site's store.
import type { Derived, TableLimits } from '@foliwake/tabular-core';

import type { CodeReleaseId } from '../publish/records.js';
import type { CredentialedSite } from '../sites/config.js';
import type { CollectionConfigs } from './requests.js';
import { collectionSiteOf, workingTreeCollectionFiles } from './site-code.js';

/** The options of a source sync about collections (part of SyncOptions). */
export interface CollectionSyncOptions {
  /**
   * The collections of the live code, of the code waiting in preview and of a migration sync's prepared code, read
   * once per job before its session opens. Absent, or null: the sync reads no table files (the setting is off).
   */
  collections?: () => Promise<CollectionConfigs | null>;
  /** Writes a version the sync derived to the site's store; absent: versions are derived but not written. */
  collectionVersions?: (derived: Derived) => Promise<void>;
  /** The limits of table files (tests); default TABLE_LIMITS. */
  tableLimits?: TableLimits;
  /**
   * TEST-ONLY seams of the table reading (never set by the CLI, settings or runtime configuration): `held` is told
   * how many parsed tables are held at once; `beforePromote` runs before a union is written into the snapshot;
   * `write` runs before any table file is written (a throw is a failed write).
   */
  tableSeams?: {
    held?(count: number): void;
    beforePromote?(path: string): Promise<void> | void;
    write?(file: string): Promise<void> | void;
    /** Runs after every live table was read, before the unions of pass 2. */
    beforeUnions?(): Promise<void> | void;
  };
}

/**
 * The collection options of a sync of `config`; empty when the setting is off or the store credentials are missing.
 * `prepared`: the code a migration sync checks pages against (`sync --code`); its tables are read as waiting code's.
 */
export function collectionSyncOptions(
  config: CredentialedSite,
  prepared: CodeReleaseId | null = null,
): Omit<CollectionSyncOptions, 'tableLimits' | 'tableSeams'> {
  if (!config.collections || config.missingCredentials.length > 0) return {};
  const store = async () => (await import('../store/index.js')).openStore(config.store);
  return {
    collections: async () => {
      const configs = await (await import('./code-configs.js')).readCollectionConfigs(await store(), prepared);
      return { ...configs, workingDocuments: collectionSiteOf(await workingTreeCollectionFiles(config.codeRoot)) };
    },
    collectionVersions: async (derived) => (await import('./version-store.js')).writeVersion(await store(), derived),
  };
}

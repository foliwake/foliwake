// The record of a code release (releases-delivery.md §3.2): the digest of each file, and what readers must know before
// they read any of them.
import type { SiteConfig } from '@foliwake/release-formats/site-config';
import { SETTINGS_MIN_READER } from '@foliwake/release-formats/site-settings';

import { documentCollections } from '../collections/document-roots.js';
import { collectionSiteOf } from '../collections/site-code.js';
import { type Digest, digestBytes } from '../shared/canonical.js';
import { collectionFilesOf } from './code-config-checks.js';
import type { CodeReleaseRecord } from './records.js';

function digestsOf(files: ReadonlyMap<string, Buffer>): Record<string, Digest> {
  const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(sorted.map(([file, bytes]) => [file, digestBytes(bytes)]));
}

/** `files` were checked: their collections parse. Code without documents keeps the record, and ID, it always had. */
export function codeReleaseRecord(
  files: ReadonlyMap<string, Buffer>,
  htmlContract: number,
  config: SiteConfig,
): CodeReleaseRecord {
  const readsDocuments = documentCollections(collectionSiteOf(collectionFilesOf(files))).length > 0;
  return {
    schema: 'code-release/1',
    html_contract: htmlContract,
    shell: 'shell.json',
    component_assets: 'components/components.json',
    files: digestsOf(files),
    site_settings: { version: 1, min_reader: SETTINGS_MIN_READER, config },
    ...(readsDocuments ? { collection_documents: true } : {}),
  };
}

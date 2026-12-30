// Query indexes and the sitemap of a site release, moved from index.ts.
//
// Every operation that creates a site release builds its indexes after the final
// (content release, code release, parent) is chosen and before the site release
// record is uploaded (a full rollback copies the target's manifest instead, after
// verifying each reused object). Recovery of an ambiguous CAS reuses the prepared
// release and never comes here. Code without query.yaml: no indexes (the record
// has no `indexes` field).

import {
  type IndexBuild,
  type IndexCodeInputs,
  INDEX_TYPE,
  SITEMAP_TYPE,
  buildIndexes,
  indexKey,
  listsComputedProperty,
  sitemapKey,
  sitemapScope,
} from './indexes.js';
import { QUERY_FILE, type QueryConfig, parseQueryConfig } from '@foliwake/release-formats/query';
import type { SiteChrome } from '@foliwake/release-formats/site-chrome';
import { putEntryObject } from '@foliwake/versioned-repository/foliwake-records';

import { readCodeSiteConfig } from './code-artifact.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type Channel,
  type CodeReleaseId,
  type CodeReleaseRecord,
  type ContentReleaseRecord,
  type KeyPrefix,
  type SiteReleaseRecord,
  codeFileKey,
  codeReleaseId,
  codeReleaseKey,
  optionalPropertyOf,
  trustRecord,
} from './records.js';
import * as timings from '../observability/timings.js';
import { digestBytes } from '../shared/canonical.js';
import type { Store } from '../store/types.js';

type ForEachBounded = <T>(items: readonly T[], fn: (item: T) => Promise<void>) => Promise<void>;

// The index and sitemap fields of a site release record.
export type ReleaseIndexes = Pick<SiteReleaseRecord, 'indexes' | 'sitemap'>;

// The record fields of a build (absent fields: no indexes / no sitemap).
export function indexFields(build: IndexBuild | null): ReleaseIndexes {
  const fields: ReleaseIndexes = {};
  if (build) fields.indexes = build.manifest;
  if (build?.sitemap) fields.sitemap = build.sitemap.entry;
  return fields;
}

// Purge scope of the indexes (query-index.md §5): the union of the old and the new
// release's targets whose entry differs (digest changed, added or removed), as logical paths,
// plus the sitemap's old and new targets when its digest, target or presence differs.
export function indexScope(before: ReleaseIndexes, after: ReleaseIndexes): string[] {
  const targets = new Set([...Object.keys(before.indexes ?? {}), ...Object.keys(after.indexes ?? {})]);
  const scope = [...targets].filter(
    (target) => (before.indexes?.[target]?.digest ?? null) !== (after.indexes?.[target]?.digest ?? null),
  );
  return [...new Set([...scope, ...sitemapScope(before.sitemap, after.sitemap)])].sort();
}

/** What an index takes from the shell: its `lang`, and its `chrome` (fragment pages are not listed). */
function shellIndexInputs(shell: unknown): Pick<IndexCodeInputs, 'shellLang' | 'chrome'> {
  const lang = optionalPropertyOf(shell, 'lang');
  const chrome = optionalPropertyOf(shell, 'chrome');
  const hasChrome = chrome !== null && typeof chrome === 'object';
  return { shellLang: typeof lang === 'string' ? lang : '', ...(hasChrome ? { chrome: chrome as SiteChrome } : {}) };
}

/** What the indexes of one site release are built from. */
export interface IndexRequest {
  /** Live media URLs are under the code's `delivery.assetPrefix`; preview has them at the root of its host. */
  channel: Channel;
  /** May be a reader, called only when the code has query.yaml. */
  entries: ContentReleaseRecord['entries'] | (() => Promise<ContentReleaseRecord['entries']>);
  /** With its record when the caller holds it (no extra read). */
  code: { id: CodeReleaseId; record?: CodeReleaseRecord | undefined };
  /** The operation, with the sitemap origin pinned on it. */
  intent: PublishIntent;
}

/** What a code release gives its indexes: `assetPrefix` is '' unless an index lists a computed property. */
type CodeIndexInputs = Omit<IndexCodeInputs, 'mediaPrefix'> & { assetPrefix: string };

/** The index inputs of code releases (read once per code ID) and the indexes built from them. */
export function indexBuilds(core: PublisherCore) {
  const { store, readStoredRecord } = core;

  // Code ID -> its query.yaml, shell lang and asset prefix (immutable; this publisher's store only).
  // Failures are not cached.
  const indexInputs = new Map<CodeReleaseId, CodeIndexInputs>();

  // A code release file listed in its record, digest-checked (PUBLISH_INDEX_INVALID otherwise).
  async function codeFileOf(cdId: CodeReleaseId, record: CodeReleaseRecord, file: string): Promise<Buffer> {
    const object = await store.get(codeFileKey(cdId, file));
    if (object.status !== 'ok' || digestBytes(object.body) !== record.files[file]) {
      throw new PublishError(
        'PUBLISH_INDEX_INVALID',
        `Code release ${cdId}: ${file} is missing or does not match its digest; no index can be built from it.`,
      );
    }
    return object.body;
  }

  // Where live pages of this code have their media. site.yaml is read only when an index needs it.
  async function assetPrefixOf(cdId: CodeReleaseId, record: CodeReleaseRecord, config: QueryConfig): Promise<string> {
    if (!config.indices.some(listsComputedProperty)) return '';
    const { delivery } = await readCodeSiteConfig(store, cdId, record);
    return delivery.assetPrefix ?? '';
  }

  // `known`: the record the caller already holds (no extra read); it must still hash to the ID.
  async function indexInputsOf(cdId: CodeReleaseId, knownRecord?: CodeReleaseRecord): Promise<CodeIndexInputs> {
    const known = indexInputs.get(cdId);
    if (known) return known;
    const stored: unknown = knownRecord ?? (await readStoredRecord(codeReleaseKey(cdId)));
    if (codeReleaseId(stored) !== cdId)
      throw new PublishError('PUBLISH_INDEX_INVALID', `Code release ${cdId}: the record does not hash to its ID.`);
    const record = trustRecord('code-release', stored);
    let config: IndexCodeInputs['config'] = null;
    if (Object.hasOwn(record.files, QUERY_FILE)) {
      const parsed = parseQueryConfig(await codeFileOf(cdId, record, QUERY_FILE));
      // Validated when the code release was prepared: a failure here is damage, never "no indexes".
      if (!parsed.config)
        throw new PublishError(
          'PUBLISH_INDEX_INVALID',
          `Code release ${cdId}: ${QUERY_FILE} is not valid (${parsed.problems.join('; ')}).`,
        );
      config = parsed.config;
    }
    let shell: unknown = null;
    if (config !== null) shell = JSON.parse((await codeFileOf(cdId, record, record.shell)).toString('utf8'));
    const assetPrefix = config === null ? '' : await assetPrefixOf(cdId, record, config);
    const inputs: CodeIndexInputs = { config, ...shellIndexInputs(shell), assetPrefix };
    indexInputs.set(cdId, inputs);
    return inputs;
  }

  // The indexes (and sitemap) of one site release: built in memory; nothing is written. Throws PUBLISH_INDEX_LIMIT.
  // Code without query.yaml costs no request beyond the code record and records no timing phase.
  async function prepareIndexes({ channel, entries, code, intent }: IndexRequest): Promise<IndexBuild | null> {
    const { assetPrefix, ...inputs } = await indexInputsOf(code.id, code.record);
    if (inputs.config === null) return null;
    const rows = typeof entries === 'function' ? await entries() : entries;
    const mediaPrefix = channel === 'live' ? assetPrefix : '';
    const sitemapOrigin = intent.sitemap_origin ?? null;
    return timings.phase('indexes.build', async () => buildIndexes(rows, { ...inputs, mediaPrefix }, sitemapOrigin));
  }

  return { prepareIndexes };
}

/** Writing and verifying the index and sitemap objects of a release. */
export function indexObjects(store: Store, forEachBounded: ForEachBounded) {
  // Create-only uploads of built index and sitemap objects (an existing object must hold the same bytes).
  async function uploadIndexes(build: IndexBuild | null, prefix: KeyPrefix): Promise<void> {
    if (!build) return;
    const { sitemap } = build;
    await timings.phase('indexes.upload', async () => {
      await forEachBounded(build.indexes, async (index) => {
        await putEntryObject(store, indexKey(index.entry.digest, prefix), index.bytes, INDEX_TYPE);
      });
      if (sitemap) await putEntryObject(store, sitemapKey(sitemap.entry.digest, prefix), sitemap.bytes, SITEMAP_TYPE);
    });
  }

  // Full rollback: every index object and sitemap the copied manifests name are digest-checked before the commit.
  async function verifyIndexes(fields: ReleaseIndexes, prefix: KeyPrefix): Promise<void> {
    const objects = Object.entries(fields.indexes ?? {}).map(([target, entry]) => ({
      what: `index ${target}`,
      key: indexKey(entry.digest, prefix),
      digest: entry.digest,
    }));
    if (fields.sitemap)
      objects.push({ what: 'sitemap', key: sitemapKey(fields.sitemap.digest, prefix), digest: fields.sitemap.digest });
    if (objects.length === 0) return;
    await timings.phase('indexes.verify', () =>
      forEachBounded(objects, async ({ what, key, digest }) => {
        const object = await store.get(key);
        if (object.status !== 'ok' || digestBytes(object.body) !== digest) {
          throw new PublishError(
            'PUBLISH_INDEX_INVALID',
            `The ${what} of the rollback target (${digest}) is missing from the store or does not match its digest; live is unchanged.`,
          );
        }
      }),
    );
  }

  return { uploadIndexes, verifyIndexes };
}

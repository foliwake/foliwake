// The stored files of the sitemap that `sitemap` in site.yaml asks for (docs/contracts/releases-delivery.md §3.7):
// numbered parts, the index that names them, and the manifest that lists them all. A site release names the manifest
// (`sitemap_files`). Building them is the publisher's (src/publish/sitemap-build.ts); no route serves them yet.
import { type Digest, hexOf } from '@foliwake/versioned-repository/canonical';

import { publicOrigin } from './discovery.js';
import { SITEMAP_PARTS_LIMIT, sitemapSettingTargetProblem } from './sitemap-setting.js';

export const SITEMAP_FILES_SCHEMA = 'sitemap/1';

/** `sitemap-manifests/sha256/<hex>`. The index and the parts have the key of any sitemap (indexes.ts sitemapKey). */
export const sitemapManifestKey = (digest: string): string => `sitemap-manifests/sha256/${hexOf(digest)}`;

/** One part: the first page path in it, its digest, and how many addresses it has. */
export type SitemapPart = readonly [first: string, digest: Digest, urls: number];

export interface SitemapManifest {
  schema: typeof SITEMAP_FILES_SCHEMA;
  /** The live origin of every address in the files. */
  origin: string;
  /** Where the index is served; part `n` is at sitemapPartPath(target, n). */
  target: string;
  /** The digest of the access.yaml the pages were chosen by; null: the code release lists none. */
  access: Digest | null;
  index: Digest;
  urls: number;
  /** In path order. */
  parts: SitemapPart[];
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const FIELDS = ['access', 'index', 'origin', 'parts', 'schema', 'target', 'urls'];

const isDigest = (value: unknown): value is Digest => typeof value === 'string' && DIGEST.test(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function isPart(value: unknown): value is SitemapPart {
  if (!Array.isArray(value) || value.length !== 3) return false;
  const [first, digest, urls] = value as unknown[];
  return typeof first === 'string' && first.startsWith('/') && isDigest(digest) && isCount(urls);
}

/** Parts in path order whose addresses add up to `urls`. */
function arePartsOf(value: unknown, urls: unknown): value is SitemapPart[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > SITEMAP_PARTS_LIMIT) return false;
  if (!value.every(isPart)) return false;
  const isOrdered = value.every((part, i) => i === 0 || value[i - 1]![0] < part[0]);
  return isOrdered && value.reduce((sum, part) => sum + part[2], 0) === urls;
}

function parsedJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}

/** Reads stored manifest bytes, already checked against their digest; null: they are no manifest of this format. */
export function parseSitemapManifest(bytes: Uint8Array): SitemapManifest | null {
  const value = parsedJson(bytes);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { schema, origin, target, access, index, urls, parts } = record;
  if (schema !== SITEMAP_FILES_SCHEMA || Object.keys(record).sort().join() !== FIELDS.join()) return null;
  if (typeof origin !== 'string' || publicOrigin(origin) !== origin) return null;
  if (typeof target !== 'string' || sitemapSettingTargetProblem(target) !== null) return null;
  if ((access !== null && !isDigest(access)) || !isDigest(index)) return null;
  if (!isCount(urls) || !arePartsOf(parts, urls)) return null;
  return { schema, origin, target, access, index, urls, parts };
}

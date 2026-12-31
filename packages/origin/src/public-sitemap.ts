// Whether anybody may read a file of the sitemap of site.yaml, and which stored file it is: decided for every answer,
// by the delivery and, where there is one, again by the read broker, with this one function. Everything it goes by is
// of the release that is live at that moment; no token makes more of it readable. A release that is refused is
// refused as a whole, its index and every part.
import { accessRulesOf, sitemapClosedProblem } from '@foliwake/release-formats/advertised';
import { ACCESS_FILE, type AccessConfig } from '@foliwake/release-formats/access';
import {
  type SitemapManifest,
  parseSitemapManifest,
  sitemapFileAt,
  sitemapManifestKey,
  sitemapPartNumber,
  sitemapRoutes,
} from '@foliwake/release-formats/sitemap-files';
import { type Digest, digestBytes } from '@foliwake/versioned-repository/canonical';
import type { SitemapFilesEntry } from '@foliwake/versioned-repository/foliwake-records';

export type SitemapRelease = { code_release: string; sitemap_files?: SitemapFilesEntry };
/** The entry of a release that has files. */
type WithFiles = SitemapFilesEntry & { manifest: Digest; origin: string };

/** How each side reads what the decision needs. A read that fails throws: nothing is shown then. */
export interface SitemapReads {
  /** The digests of the files that the code release lists. */
  codeFiles(codeRelease: string): Promise<Readonly<Record<string, string>>>;
  /** The rules of the code release, from a file that matches its digest; null: it lists none. */
  accessRules(codeRelease: string): Promise<AccessConfig | null>;
  /** The stored bytes; null: the store does not have them. */
  object(key: string): Promise<Uint8Array | null>;
  /** Whether this delivery closes every page when the code has no access rules. */
  closedWithoutRules: boolean;
}

export type SitemapDecision =
  | { status: 'file'; digest: string }
  /** The release has no such file: an ordinary 404. */
  | { status: 'none' }
  /** It has one, and it may not be shown. */
  | { status: 'closed'; problem: string };

const closed = (problem: string): SitemapDecision => ({ status: 'closed', problem });

/** What the release says of its sitemap when `route` is the index or a part of it; null: it is none of them. */
export function sitemapAtRoute({ sitemap_files: entry }: SitemapRelease, route: string): WithFiles | null {
  if (!entry?.manifest || entry.origin === null) return null;
  const part = sitemapPartNumber(entry.target, route);
  const isFile = route === entry.target || (part !== null && part <= entry.parts);
  return isFile ? (entry as WithFiles) : null;
}

async function manifestOf(entry: WithFiles, { object }: SitemapReads): Promise<SitemapManifest | null> {
  const bytes = await object(sitemapManifestKey(entry.manifest));
  if (bytes === null || digestBytes(bytes) !== entry.manifest) return null;
  const manifest = parseSitemapManifest(bytes);
  const isOfRelease =
    manifest?.origin === entry.origin && manifest.target === entry.target && manifest.parts.length === entry.parts;
  return isOfRelease ? manifest : null;
}

/** Why the rules of the release's code close its sitemap; null: they do not. */
async function closedByRules(release: SitemapRelease, entry: SitemapFilesEntry, reads: SitemapReads) {
  const config = await reads.accessRules(release.code_release);
  const access = config === null ? accessRulesOf(null, null) : ({ state: 'rules', config } as const);
  return sitemapClosedProblem(sitemapRoutes(entry.target, entry.parts), { ...reads, access });
}

export async function publicSitemapFile(
  release: SitemapRelease,
  route: string,
  reads: SitemapReads,
): Promise<SitemapDecision> {
  const entry = sitemapAtRoute(release, route);
  if (entry === null) return { status: 'none' };
  const problem = await closedByRules(release, entry, reads);
  if (problem !== null) return closed(problem);
  const manifest = await manifestOf(entry, reads);
  if (manifest === null) return closed('its list of parts is missing or damaged');
  const files = await reads.codeFiles(release.code_release);
  const accessDigest = Object.hasOwn(files, ACCESS_FILE) ? files[ACCESS_FILE] : null;
  if (manifest.access !== accessDigest) return closed(`it was made with another ${ACCESS_FILE}`);
  const digest = sitemapFileAt(manifest, route);
  return digest === null ? { status: 'none' } : { status: 'file', digest };
}

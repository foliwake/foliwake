// What an address of the sitemap of site.yaml answers: decided anew for every answer, by the delivery and, where there
// is one, again by the read broker, with this one function. Everything it goes by is of the release that is live at
// that moment; no token makes more of it readable. A refusal closes the index and every part alike.
//
//   file       the stored file of the route                                                 200 or 304
//   none       the release has no such file                                                 404
//   closed     it has files, and nobody may see them: the rules, another live address       404
//   broken     what is stored is missing, damaged or does not belong together               503
//
// Every one of them is `no-store` (sitemap-routes.ts). A read that fails is an exception, and a 503 too.
import { accessRulesOf, sitemapClosedProblem } from '@foliwake/release-formats/advertised';
import { ACCESS_FILE } from '@foliwake/release-formats/access';
import {
  type SitemapManifest,
  isSitemapAddress,
  parseSitemapManifest,
  sitemapFileAt,
  sitemapManifestKey,
  sitemapPartNumber,
  sitemapRoutes,
} from '@foliwake/release-formats/sitemap-files';
import { SITEMAP_PARTS_LIMIT } from '@foliwake/release-formats/sitemap-setting';
import { type Digest, digestBytes } from '@foliwake/versioned-repository/canonical';
import type { SitemapFilesEntry } from '@foliwake/versioned-repository/foliwake-records';

export type SitemapRelease = { code_release: string; sitemap_files?: SitemapFilesEntry };

/** How each side reads what the decision needs. A read that fails throws: nothing is shown then. */
export interface SitemapReads {
  /** The digests of the files that the code release lists. */
  codeFiles(codeRelease: string): Promise<Readonly<Record<string, string>>>;
  /** Its access.yaml as the store has it now, never from memory; null: the store does not have it. */
  accessFile(codeRelease: string): Promise<Uint8Array | null>;
  /** An object named by its digest; null: the store does not have it. */
  object(key: string): Promise<Uint8Array | null>;
  /** Whether this delivery closes every page when the code has no access rules. */
  closedWithoutRules: boolean;
  /** The delivery's live address; undefined: not known here (the broker), and not compared. */
  liveOrigin?: string | null;
}

export type SitemapDecision =
  { status: 'file'; digest: Digest } | { status: 'none' } | { status: 'closed' | 'broken'; problem: string };

/** The entry of a release that has files. */
type WithFiles = SitemapFilesEntry & { manifest: Digest; origin: string };

const NONE: SitemapDecision = { status: 'none' };
const closed = (problem: string): SitemapDecision => ({ status: 'closed', problem });
const broken = (problem: string): SitemapDecision => ({ status: 'broken', problem });

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isCount = (value: unknown, limit: number): boolean =>
  Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= limit;

/** Whether the code of the release asks for a sitemap, and `route` is an address of it in this or another release. */
export function ownsSitemapAddress({ sitemap_files: entry }: SitemapRelease, route: string): boolean {
  return entry !== undefined && isSitemapAddress(entry.target, route);
}

function isSound(entry: SitemapFilesEntry): entry is WithFiles {
  const isNamed = typeof entry.manifest === 'string' && DIGEST.test(entry.manifest) && typeof entry.origin === 'string';
  return isNamed && isCount(entry.parts, SITEMAP_PARTS_LIMIT) && isCount(entry.urls, Number.MAX_SAFE_INTEGER);
}

const isRouteOf = ({ target, parts }: WithFiles, route: string): boolean =>
  route === target || (sitemapPartNumber(target, route) ?? Infinity) <= parts;

async function manifestOf(entry: WithFiles, { object }: SitemapReads): Promise<SitemapManifest | null> {
  const bytes = await object(sitemapManifestKey(entry.manifest));
  if (bytes === null || digestBytes(bytes) !== entry.manifest) return null;
  const manifest = parseSitemapManifest(bytes);
  if (manifest === null) return null;
  const isSameSite = manifest.origin === entry.origin && manifest.target === entry.target;
  return isSameSite && manifest.parts.length === entry.parts && manifest.urls === entry.urls ? manifest : null;
}

/** Null: anybody may see the sitemap by the rules of the release's code. */
async function refusedByRules(
  entry: WithFiles,
  codeRelease: string,
  digest: string | null,
  reads: SitemapReads,
): Promise<SitemapDecision | null> {
  const access = accessRulesOf(digest, digest === null ? null : await reads.accessFile(codeRelease));
  if (access.state === 'unreadable') return broken(access.problem);
  const problem = sitemapClosedProblem(sitemapRoutes(entry.target, entry.parts), { ...reads, access });
  return problem === null ? null : closed(problem);
}

export async function publicSitemapFile(
  release: SitemapRelease,
  route: string,
  reads: SitemapReads,
): Promise<SitemapDecision> {
  const entry = release.sitemap_files;
  if (entry?.manifest === undefined || !ownsSitemapAddress(release, route)) return NONE;
  if (!isSound(entry)) return broken('what its release says of it is damaged');
  if (!isRouteOf(entry, route)) return NONE;
  const { liveOrigin } = reads;
  if (liveOrigin !== undefined && entry.origin !== liveOrigin) {
    const now = liveOrigin ?? 'not configured';
    return closed(`it was made for ${entry.origin}, and the live address is ${now}; publish again`);
  }
  const files = await reads.codeFiles(release.code_release);
  const accessDigest = Object.hasOwn(files, ACCESS_FILE) ? files[ACCESS_FILE]! : null;
  const refused = await refusedByRules(entry, release.code_release, accessDigest, reads);
  if (refused !== null) return refused;
  const manifest = await manifestOf(entry, reads);
  if (manifest === null) return broken('its list of parts is missing or damaged');
  if (manifest.access !== accessDigest) return broken(`it was made with another ${ACCESS_FILE}`);
  const digest = sitemapFileAt(manifest, route);
  return digest === null ? NONE : { status: 'file', digest };
}

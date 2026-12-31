// The sitemap that `sitemap` in site.yaml asks for, as a pure function of a release: which pages it lists, how they are
// cut into parts, and the exact bytes of the parts, the index and the manifest. Every build is a whole one, so what an
// earlier release had can never change the bytes; a part whose pages stayed keeps its digest, and is not sent again
// (sitemap-steps.ts).
import {
  type AccessRules,
  type AdvertisedRelease,
  isAdvertised,
  sitemapClosedProblem,
} from '@foliwake/release-formats/advertised';
import { SITEMAP_FILES_SCHEMA, type SitemapManifest, type SitemapPart } from '@foliwake/release-formats/sitemap-files';
import { SITEMAP_PARTS_LIMIT, type SitemapSetting, sitemapPartPath } from '@foliwake/release-formats/sitemap-setting';
import { type SiteChrome, fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';
import type { SitemapFilesEntry, SitemapNone } from '@foliwake/versioned-repository/foliwake-records';

import { type Digest, canonicalBytes, digestBytes, sha256Hex } from '../shared/canonical.js';
import { PublishError } from './errors.js';
import type { ContentEntry } from './records.js';

type Entries = Readonly<Record<string, ContentEntry>>;

/** One release as its sitemap sees it. */
export interface SitemapSide {
  setting: SitemapSetting;
  entries: Entries;
  access: AccessRules;
  /** The digest its code release lists for access.yaml; null: none. */
  accessDigest: Digest | null;
  chrome: SiteChrome | null;
  closedWithoutRules: boolean;
}

export const SITEMAP_BUILD_LIMITS = Object.freeze({
  /** A part ends after about one path in so many, by the hash of the path alone. */
  averageUrls: 5_000,
  partUrls: 10_000,
  partBytes: 2 * 1024 * 1024,
  parts: SITEMAP_PARTS_LIMIT,
  /** An address must be shorter than 2,048 characters (sitemaps.org). */
  addressChars: 2_047,
  /** The index and the manifest are each read whole by a Worker. */
  objectBytes: WORKER_READ_LIMITS.maxObjectBytes,
});
export type SitemapBuildLimits = { readonly [K in keyof typeof SITEMAP_BUILD_LIMITS]: number };

export interface BuiltFile {
  digest: Digest;
  bytes: Buffer;
}

export interface SitemapBuild {
  /** What the site release holds. */
  entry: SitemapFilesEntry & { manifest: Digest };
  manifest: BuiltFile;
  /** The index and the parts, as they are served. */
  files: BuiltFile[];
  /** The page paths it lists, in order. */
  paths: string[];
}

/** A sitemap, or why the site has none though it asks for one. */
export type SitemapPlan =
  { build: SitemapBuild; none?: undefined } | { build?: undefined; none: SitemapNone; why: string };

const HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n';
const NAMESPACE = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
const PART = [`${HEADER}<urlset ${NAMESPACE}>\n`, '</urlset>\n'] as const;
const INDEX = [`${HEADER}<sitemapindex ${NAMESPACE}>\n`, '</sitemapindex>\n'] as const;

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const escaped = (text: string): string => text.replace(/[&<>"']/g, (character) => ENTITIES[character]!);

function overLimit(what: string): PublishError {
  return new PublishError('PUBLISH_SITEMAP_LIMIT', `The sitemap ${what}; nothing is truncated.`);
}

const fileOf = (bytes: Buffer): BuiltFile => ({ digest: digestBytes(bytes), bytes });
const xmlFile = ([open, close]: readonly [string, string], lines: readonly string[]): BuiltFile =>
  fileOf(Buffer.from(`${open}${lines.join('')}${close}`, 'utf8'));

const releaseOf = ({ access, closedWithoutRules, chrome, entries }: SitemapSide): AdvertisedRelease => ({
  access,
  closedWithoutRules,
  fragments: fragmentPaths(chrome, entries),
});

/** Whether the side's sitemap may list a page: advertised, and below the folder of the target. */
function sitemapRule(side: SitemapSide): (path: string, entry: ContentEntry) => boolean {
  const release = releaseOf(side);
  const { target } = side.setting;
  const folder = target.slice(0, target.lastIndexOf('/') + 1);
  return (path, entry) => path.startsWith(folder) && isAdvertised(path, entry.metadata.fields, release);
}

function listedPaths(side: SitemapSide): string[] {
  const isListed = sitemapRule(side);
  return Object.keys(side.entries)
    .filter((path) => isListed(path, side.entries[path]!))
    .sort(); // code units, as every path order of a release
}

/** Whether a part ends after `path`, decided by the path alone: a change elsewhere never moves this cut. */
function endsPart(path: string, averageUrls: number): boolean {
  return Number.parseInt(sha256Hex(path).slice(0, 8), 16) < 2 ** 32 / averageUrls;
}

interface Line {
  path: string;
  xml: string;
}

/** The absolute address of a page or of a part, as XML text. */
function locOf(origin: string, path: string, { addressChars }: SitemapBuildLimits): string {
  const address = origin + path;
  if (address.length > addressChars) {
    throw overLimit(`would have an address of ${address.length} characters; at most ${addressChars} are allowed`);
  }
  return `<loc>${escaped(address)}</loc>`;
}

const lineOf = (origin: string, path: string, limits: SitemapBuildLimits): Line => ({
  path,
  xml: `<url>${locOf(origin, path, limits)}</url>\n`,
});

/** The lines cut into parts: after a path that ends one, and before a limit of a part would be passed. */
function cutParts(lines: readonly Line[], limits: SitemapBuildLimits): Line[][] {
  const frame = Buffer.byteLength(PART.join(''));
  const parts: Line[][] = [];
  let part: Line[] = [];
  let bytes = frame;
  const close = () => {
    if (part.length > 0) parts.push(part);
    part = [];
    bytes = frame;
  };
  for (const line of lines) {
    const size = Buffer.byteLength(line.xml);
    if (part.length === limits.partUrls || bytes + size > limits.partBytes) close();
    part.push(line);
    bytes += size;
    if (endsPart(line.path, limits.averageUrls)) close();
  }
  close();
  return parts;
}

function refuseLarge(what: string, { bytes }: BuiltFile, { objectBytes }: SitemapBuildLimits): void {
  if (bytes.byteLength <= objectBytes) return;
  throw overLimit(`has ${what} of ${bytes.byteLength} bytes; at most ${objectBytes} are allowed`);
}

/** The addresses the index and `count` parts are served at. */
const routesOf = (target: string, count: number): string[] => [
  target,
  ...Array.from({ length: count }, (_, i) => sitemapPartPath(target, i + 1)),
];

function filesOf(side: SitemapSide, origin: string, cut: readonly Line[][], limits: SitemapBuildLimits): SitemapBuild {
  const { target } = side.setting;
  const parts = cut.map((lines) =>
    xmlFile(
      PART,
      lines.map(({ xml }) => xml),
    ),
  );
  const [, ...partRoutes] = routesOf(target, parts.length);
  const names = partRoutes.map((route) => `<sitemap>${locOf(origin, route, limits)}</sitemap>\n`);
  const index = xmlFile(INDEX, names);
  refuseLarge('an index', index, limits);
  const paths = cut.flatMap((lines) => lines.map(({ path }) => path));
  const manifest: SitemapManifest = {
    schema: SITEMAP_FILES_SCHEMA,
    origin,
    target,
    access: side.accessDigest,
    index: index.digest,
    urls: paths.length,
    parts: cut.map((lines, i): SitemapPart => [lines[0]!.path, parts[i]!.digest, lines.length]),
  };
  const stored = fileOf(canonicalBytes(manifest));
  refuseLarge('a list of parts', stored, limits);
  const entry = { manifest: stored.digest, origin, target, parts: parts.length, urls: paths.length };
  return { entry, manifest: stored, files: [index, ...parts], paths };
}

/** The sitemap of one release under `origin` (null: the site has no live address). Throws PUBLISH_SITEMAP_LIMIT. */
export function planSitemap(
  side: SitemapSide,
  origin: string | null,
  limits: SitemapBuildLimits = SITEMAP_BUILD_LIMITS,
): SitemapPlan {
  if (origin === null) return { none: 'no-address', why: 'the site has no live address (liveUrl)' };
  const lines = listedPaths(side).map((path) => lineOf(origin, path, limits));
  const cut = cutParts(lines, limits);
  if (cut.length > limits.parts) {
    throw overLimit(`would have ${cut.length} parts; at most ${limits.parts} are allowed`);
  }
  const closed = sitemapClosedProblem(routesOf(side.setting.target, cut.length), side);
  if (closed !== null) return { none: 'closed', why: closed };
  if (lines.length === 0) return { none: 'no-pages', why: 'no page may be listed' };
  return { build: filesOf(side, origin, cut, limits) };
}

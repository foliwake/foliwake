// Site settings: `site.yaml` at the root of the site code, captured into the code release like
// access.yaml (git.ts CODE_ROOT_FILES), validated when the code release is prepared, and not served.
//
//   version: 1
//   authoring: blocks-v3
//   pageImage: first             # a page that names no image has the first picture of its body
//   delivery:
//     assetPrefix: /news/_fw     # code and media URLs of live pages under this path
//     csp: strict                # live pages send a Content-Security-Policy (default: off)
//   links:
//     external: [/about, /products/**]   # pages another system serves on the same host
//   blocks:                       # the module an embedding app loads (X-Foliwake-Blocks), for a site
//     entry: scripts/blocks.js    # whose components/components.json the engine generates
//     contract: 2
//     eventPrefix: demo
//   head:
//     fields: [topic_title, number]   # page fields each page names in <head> (`foliwake:field:<name>` meta)
//     icon: styles/icons/favicon.svg  # icons, theme colour and social preview defaults (site-head.ts)
//   chrome:                       # the pages whose bodies are every page's <header> and <footer>
//     header: /nav
//     footer: /footer
//   sitemap: true                 # the open pages, at /sitemap.xml (sitemap-setting.ts)
//   languages:                    # the folders that hold the same pages in other languages (language-settings.ts)
//     folders: { /: en, /de: de }
//   readers:                      # the right of the blocks an author closes (readers-setting.ts)
//     right: club.read
//
// `authoring` is the default dialect of the site's pages; front matter overrides it per page.
// No file, or no key, means the default of that key. Pure: no store, no clock, no environment.
import { BLOCKS_ENTRY_RULE, type BlocksEntry, parseBlocksEntry } from './blocks-entry.js';
import { AUTHORING_DIALECTS, PAGE_FIELD_NAME_MAX_LENGTH, PAGE_FIELD_NAME_PATTERN } from './constants.js';
import { assetPrefixProblem } from './delivery-paths.js';
import { type LanguageSettings, readLanguages } from './language-settings.js';
import { type ReadersSetting, readReaders } from './readers-setting.js';
import { readRedirects, type RedirectSource } from './redirect-settings.js';
export type { RedirectSource } from './redirect-settings.js';
import { DEFAULT_SITEMAP_TARGET, globProblem } from './query.js';
import { CHROME_SLOTS, type SiteChrome, chromePathProblem } from './site-chrome.js';
import { HEAD_SETTING_KEYS, type SiteHead, readHeadSettings } from './site-head.js';
import { type SitemapSetting, sitemapSettingTargetProblem } from './sitemap-setting.js';
import { type ParsedYaml, describeNode, isMap, isPair, isScalar, isSeq, nodeOffset, parseYaml } from './yaml.js';

/** The release-root file name (git.ts captures exactly this path). */
export const SITE_FILE = 'site.yaml';

export const SITE_CONFIG_LIMITS = Object.freeze({ fileBytes: 64 * 1024, externalLinks: 200, headFields: 32 });

/** The policies `delivery.csp` may name. */
export const CSP_MODES = ['off', 'strict'] as const;
export type CspMode = (typeof CSP_MODES)[number];

/** The ways `pageImage` may name: `first` takes the first picture of the page. */
export const PAGE_IMAGE_SETTINGS = ['first'] as const;
export type PageImageSetting = (typeof PAGE_IMAGE_SETTINGS)[number];

/** How live pages are delivered. */
export interface DeliverySettings {
  /** The path code and media URLs of live pages are under (`/news/_fw`); null: the host root. */
  assetPrefix: string | null;
  /** `strict`: live pages send livePageCsp (page-csp.ts). */
  csp: CspMode;
}

export interface SiteConfig {
  redirects?: RedirectSource[];
  /** The default dialect; null when the file has no `authoring` key. */
  authoring: string | null;
  /** How a page that names no image gets its page image; null: it has none. */
  pageImage: PageImageSetting | null;
  delivery: DeliverySettings;
  /** Path globs of pages another system serves on this host: links to them are not reported. */
  externalLinks: string[];
  /** The blocks module of a generated descriptor (its `blocks` key); null when the file names none. */
  blocks: BlocksEntry | null;
  /** The page fields a page names in its <head> (`head.fields`), in this order; empty: none. */
  headFields: string[];
  /** The icons, theme colour and social preview defaults of `head` (site-head.ts); null: none. */
  head: SiteHead | null;
  /** The fragment pages of the site's header and footer (`chrome`); null: pages have none. */
  chrome: SiteChrome | null;
  /** The site asks for a sitemap (`sitemap`); absent: it does not. */
  sitemap?: SitemapSetting;
  /** The folders of the site's languages (`languages`); absent: its pages have no counterparts. */
  languages?: LanguageSettings;
  /** The right of the site's closed blocks (`readers`); absent: no block of the site can be closed. */
  readers?: ReadersSetting;
}

export const DEFAULT_SITE_CONFIG: SiteConfig = Object.freeze({
  authoring: null,
  pageImage: null,
  delivery: Object.freeze({ assetPrefix: null, csp: 'off' as const }),
  externalLinks: [],
  blocks: null,
  headFields: [],
  head: null,
  chrome: null,
});

export type SiteConfigResult =
  { config: SiteConfig; problems?: undefined } | { config?: undefined; problems: string[] };

type Report = (node: unknown, message: string) => void;
type Pair = { key: unknown; value: unknown };

const ROOT_KEYS = [
  'version',
  'authoring',
  'pageImage',
  'delivery',
  'links',
  'blocks',
  'head',
  'chrome',
  'redirects',
  'sitemap',
  'languages',
  'readers',
];
const DELIVERY_KEYS = ['assetPrefix', 'csp'];
const LINKS_KEYS = ['external'];
const SITEMAP_KEYS = ['target'];
const HEAD_KEYS = ['fields', ...HEAD_SETTING_KEYS];
// Front matter keys with a place of their own: never page fields, so never in `head.fields`.
const NOT_PAGE_FIELDS = ['id', 'path', 'title', 'description', 'lang', 'template', 'authoring'];

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const scalarOf = (node: unknown): unknown => (isScalar(node) ? node.value : undefined);

// The known pairs of a mapping by key; an unknown key is reported.
function pairsOf(
  map: { items: unknown[] },
  known: readonly string[],
  where: string,
  report: Report,
): Map<string, Pair> {
  const pairs = new Map<string, Pair>();
  for (const pair of map.items) {
    if (!isPair(pair)) continue;
    const key = scalarOf(pair.key);
    if (typeof key === 'string' && known.includes(key)) pairs.set(key, pair);
    else report(pair.key, `${where}unknown key ${JSON.stringify(key ?? null)}; allowed: ${known.join(', ')}`);
  }
  return pairs;
}

function readAuthoring(pair: Pair | undefined, report: Report): string | null {
  if (!pair) return null;
  const value = scalarOf(pair.value);
  if (typeof value === 'string' && AUTHORING_DIALECTS.includes(value)) return value;
  const allowed = AUTHORING_DIALECTS.join(', ');
  report(pair.value ?? pair.key, `authoring: unknown dialect ${JSON.stringify(value ?? null)}; allowed: ${allowed}`);
  return null;
}

function readPageImage(pair: Pair | undefined, report: Report): PageImageSetting | null {
  if (!pair) return null;
  const value = scalarOf(pair.value);
  const setting = PAGE_IMAGE_SETTINGS.find((known) => known === value);
  if (setting !== undefined) return setting;
  const allowed = PAGE_IMAGE_SETTINGS.join(', ');
  report(pair.value ?? pair.key, `pageImage: unknown value ${JSON.stringify(value ?? null)}; allowed: ${allowed}`);
  return null;
}

function readAssetPrefix(pair: Pair | undefined, report: Report): string | null {
  if (!pair) return null;
  const value = scalarOf(pair.value);
  const problem = assetPrefixProblem(value);
  if (problem === null) return value as string;
  report(pair.value ?? pair.key, `delivery.assetPrefix ${problem}`);
  return null;
}

function readCsp(pair: Pair | undefined, report: Report): CspMode {
  if (!pair) return 'off';
  const value = scalarOf(pair.value);
  if (CSP_MODES.some((mode) => mode === value)) return value as CspMode;
  const allowed = CSP_MODES.join(', ');
  report(pair.value ?? pair.key, `delivery.csp: unknown policy ${JSON.stringify(value ?? null)}; allowed: ${allowed}`);
  return 'off';
}

function readDelivery(pair: Pair | undefined, report: Report): DeliverySettings {
  if (!pair) return DEFAULT_SITE_CONFIG.delivery;
  if (!isMap(pair.value)) {
    report(pair.value ?? pair.key, `delivery must be a mapping, found ${describeNode(pair.value)}`);
    return DEFAULT_SITE_CONFIG.delivery;
  }
  const fields = pairsOf(pair.value, DELIVERY_KEYS, 'delivery: ', report);
  return { assetPrefix: readAssetPrefix(fields.get('assetPrefix'), report), csp: readCsp(fields.get('csp'), report) };
}

function readGlobList(node: unknown, report: Report): string[] {
  if (!isSeq(node)) {
    report(node, `links.external must be a list of path globs, found ${describeNode(node)}`);
    return [];
  }
  if (node.items.length > SITE_CONFIG_LIMITS.externalLinks) {
    report(node, `links.external lists ${node.items.length} globs; at most ${SITE_CONFIG_LIMITS.externalLinks}`);
    return [];
  }
  const globs: string[] = [];
  for (const item of node.items) {
    const value = scalarOf(item);
    const problem = typeof value === 'string' ? globProblem(value) : `must be a string, found ${describeNode(item)}`;
    if (problem === null) globs.push(value as string);
    else report(item, `links.external: glob ${JSON.stringify(value ?? null)} ${problem}`);
  }
  return globs;
}

function readLinks(pair: Pair | undefined, report: Report): string[] {
  if (!pair) return [];
  if (!isMap(pair.value)) {
    report(pair.value ?? pair.key, `links must be a mapping, found ${describeNode(pair.value)}`);
    return [];
  }
  const external = pairsOf(pair.value, LINKS_KEYS, 'links: ', report).get('external');
  return external ? readGlobList(external.value, report) : [];
}

// A mapping of plain scalars ({entry, contract, eventPrefix}); the shared rule of blocks-entry.ts decides.
function readBlocks(pair: Pair | undefined, report: Report): BlocksEntry | null {
  if (!pair) return null;
  if (!isMap(pair.value)) {
    report(pair.value ?? pair.key, `blocks must be a mapping, found ${describeNode(pair.value)}`);
    return null;
  }
  const fields: Record<string, unknown> = {};
  for (const item of pair.value.items) {
    if (isPair(item)) fields[String(scalarOf(item.key))] = scalarOf(item.value);
  }
  const blocks = parseBlocksEntry(fields);
  if (blocks === null) report(pair.value, BLOCKS_ENTRY_RULE);
  return blocks;
}

/** Why `name` cannot be in `head.fields` (null: it can). */
export function headFieldProblem(name: unknown): string | null {
  if (typeof name !== 'string') return 'must be a page field name';
  if (NOT_PAGE_FIELDS.includes(name)) return 'is a front matter key with a meaning of its own, not a page field';
  const shaped = name.length <= PAGE_FIELD_NAME_MAX_LENGTH && PAGE_FIELD_NAME_PATTERN.test(name);
  if (!shaped) {
    const length = `at most ${PAGE_FIELD_NAME_MAX_LENGTH} characters`;
    return `is not a page field name (a lower-case letter, then lower-case letters, digits and _, ${length})`;
  }
  return null;
}

function readFieldList(node: unknown, report: Report): string[] {
  if (!isSeq(node)) {
    report(node, `head.fields must be a list of page field names, found ${describeNode(node)}`);
    return [];
  }
  if (node.items.length > SITE_CONFIG_LIMITS.headFields) {
    report(node, `head.fields lists ${node.items.length} names; at most ${SITE_CONFIG_LIMITS.headFields}`);
    return [];
  }
  const names: string[] = [];
  for (const item of node.items) {
    const value = scalarOf(item);
    const problem = names.includes(value as string) ? 'is listed twice' : headFieldProblem(value);
    if (problem === null) names.push(value as string);
    else report(item, `head.fields: ${JSON.stringify(value ?? null)} ${problem}`);
  }
  return names;
}

type HeadConfig = Pick<SiteConfig, 'headFields' | 'head'>;

function readHead(pair: Pair | undefined, report: Report): HeadConfig {
  if (!pair) return { headFields: [], head: null };
  if (!isMap(pair.value)) {
    report(pair.value ?? pair.key, `head must be a mapping, found ${describeNode(pair.value)}`);
    return { headFields: [], head: null };
  }
  const pairs = pairsOf(pair.value, HEAD_KEYS, 'head: ', report);
  const fields = pairs.get('fields');
  const head = readHeadSettings(pairs, (node, field, message) => report(node, `${field}: ${message}`));
  return { headFields: fields ? readFieldList(fields.value, report) : [], head };
}

function readChromePath(pair: Pair, slot: string, report: Report): string | null {
  const value = scalarOf(pair.value);
  const problem = chromePathProblem(value);
  if (problem === null) return value as string;
  report(pair.value ?? pair.key, `chrome.${slot} ${JSON.stringify(value ?? null)} ${problem}`);
  return null;
}

function readChrome(pair: Pair | undefined, report: Report): SiteChrome | null {
  if (!pair) return null;
  if (!isMap(pair.value)) {
    const found = describeNode(pair.value);
    report(pair.value ?? pair.key, `chrome must be a mapping of header and footer pages, found ${found}`);
    return null;
  }
  const slots = pairsOf(pair.value, CHROME_SLOTS, 'chrome: ', report);
  if (slots.size === 0) report(pair.value, 'chrome names no page; give `header`, `footer` or both');
  const chrome: SiteChrome = {};
  for (const [slot, slotPair] of slots) {
    const path = readChromePath(slotPair, slot, report);
    if (path !== null) chrome[slot as keyof SiteChrome] = path;
  }
  return chrome;
}

function readSitemapTarget(pair: Pair, report: Report): string {
  const value = scalarOf(pair.value);
  const problem = typeof value === 'string' ? sitemapSettingTargetProblem(value) : 'must be a path ending in .xml';
  if (problem === null) return value as string;
  report(pair.value ?? pair.key, `sitemap.target ${JSON.stringify(value ?? null)} ${problem}`);
  return DEFAULT_SITEMAP_TARGET;
}

function readSitemap(pair: Pair, report: Report): SitemapSetting {
  const setting = { target: DEFAULT_SITEMAP_TARGET };
  if (scalarOf(pair.value) === true) return setting;
  if (!isMap(pair.value)) {
    const found = describeNode(pair.value);
    report(pair.value ?? pair.key, `sitemap must be \`true\` or a mapping with \`target\`, found ${found}`);
    return setting;
  }
  const fields = pairsOf(pair.value, SITEMAP_KEYS, 'sitemap: ', report);
  const target = fields.get('target');
  if (target) return { target: readSitemapTarget(target, report) };
  if (pair.value.items.length === 0) report(pair.value, 'sitemap names no `target`; write `sitemap: true`');
  return setting;
}

/** Parses and validates the bytes of `site.yaml`. Every problem is reported; a config is returned only when there is none. */
export function parseSiteConfig(bytes: Uint8Array): SiteConfigResult {
  if (bytes.byteLength > SITE_CONFIG_LIMITS.fileBytes) {
    return { problems: [`the file has ${bytes.byteLength} bytes; at most ${SITE_CONFIG_LIMITS.fileBytes}`] };
  }
  const text = decodeUtf8(bytes);
  if (text === null) return { problems: ['the file is not valid UTF-8'] };

  const parsed: ParsedYaml = parseYaml(text, { line: 1, column: 1 });
  if (parsed.issues.length > 0) {
    return { problems: parsed.issues.map((issue) => `line ${issue.line}, column ${issue.column}: ${issue.message}`) };
  }
  const problems: string[] = [];
  const report: Report = (node, message) => {
    const { line, column } = parsed.position(node ? nodeOffset(node) : 0);
    problems.push(`line ${line}, column ${column}: ${message}`);
  };
  const root = parsed.contents;
  if (!isMap(root)) {
    report(root, `the file must be a mapping with \`version: 1\`, found ${describeNode(root)}`);
    return { problems };
  }
  const fields = pairsOf(root, ROOT_KEYS, '', report);
  if (scalarOf(fields.get('version')?.value) !== 1) report(root, '`version: 1` is required');
  const redirects = fields.get('redirects');
  const sitemap = fields.get('sitemap');
  const languages = fields.get('languages');
  const readers = fields.get('readers');
  const config: SiteConfig = {
    authoring: readAuthoring(fields.get('authoring'), report),
    pageImage: readPageImage(fields.get('pageImage'), report),
    delivery: readDelivery(fields.get('delivery'), report),
    externalLinks: readLinks(fields.get('links'), report),
    blocks: readBlocks(fields.get('blocks'), report),
    ...readHead(fields.get('head'), report),
    ...(redirects ? { redirects: readRedirects(redirects.value, report) } : {}),
    chrome: readChrome(fields.get('chrome'), report),
    ...(sitemap ? { sitemap: readSitemap(sitemap, report) } : {}),
    ...(languages ? { languages: readLanguages(languages.value, report) } : {}),
    ...(readers ? { readers: readReaders(readers.value, report) } : {}),
  };
  return problems.length > 0 ? { problems } : { config };
}

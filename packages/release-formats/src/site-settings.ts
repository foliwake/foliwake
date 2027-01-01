// A prepared release stores the normalized values, including defaults. Project only understood fields,
// after hashing the complete record. Source files have their own strict grammar in site-config.ts.
import { codeReleaseId, trustRecord } from '@foliwake/versioned-repository/foliwake-records';
import { parseBlocksEntry } from './blocks-entry.js';
import { AUTHORING_DIALECTS } from './constants.js';
import { assetPrefixProblem } from './delivery-paths.js';
import { LANGUAGE_FOLDERS_LIMIT, type LanguageSettings, folderProblem } from './language-settings.js';
import { readAudienceTag } from './language-tags.js';
import { globProblem } from './query.js';
import { READERS_LEVEL, type ReadersSetting, rightProblem } from './readers-setting.js';
import { REDIRECT_SOURCE_LIMIT, redirectSource } from './redirect-settings.js';
import { CHROME_SLOTS, chromePathProblem } from './site-chrome.js';
import {
  CSP_MODES,
  PAGE_IMAGE_SETTINGS,
  SITE_CONFIG_LIMITS,
  type SiteConfig,
  headFieldProblem,
} from './site-config.js';
import { HEAD_FILE_TYPES, headFileProblem, siteNameProblem, themeColorProblem } from './site-head.js';
import { sitemapSettingTargetProblem } from './sitemap-setting.js';

export let SETTINGS_READER_LEVEL = READERS_LEVEL;
export let SETTINGS_MIN_READER = 1;

/** The level a listener that shares its answers between readers has: closed blocks are not served through one. */
const SHARED_ANSWERS_LEVEL = READERS_LEVEL - 1;

/** The reader level of a listener; `sharesAnswers`: it keeps answers in a cache that serves every reader. */
export function listenerReaderLevel(sharesAnswers: boolean): number {
  return sharesAnswers ? Math.min(SHARED_ANSWERS_LEVEL, SETTINGS_READER_LEVEL) : SETTINGS_READER_LEVEL;
}

/** The reader level a release with these settings asks for. */
export function minReaderOf(config: SiteConfig): number {
  return config.readers ? Math.max(READERS_LEVEL, SETTINGS_MIN_READER) : SETTINGS_MIN_READER;
}

/** Simulate a different build in this process. Restore both levels in test cleanup. */
export function setSettingsLevelsForTest(reader: number, minimum: number) {
  const previousReader = SETTINGS_READER_LEVEL;
  const previousMinimum = SETTINGS_MIN_READER;
  SETTINGS_READER_LEVEL = reader;
  SETTINGS_MIN_READER = minimum;
  return () => {
    SETTINGS_READER_LEVEL = previousReader;
    SETTINGS_MIN_READER = previousMinimum;
  };
}

type Fields = Record<string, unknown>;

function requireField(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(`invalid site_settings.${field}`);
}

function fields(value: unknown, name: string): Fields {
  requireField(value && typeof value === 'object' && !Array.isArray(value), name);
  return value as Fields;
}

function choice<T extends string>(value: unknown, choices: readonly T[], name: string): T {
  const found = choices.find((candidate) => candidate === value);
  requireField(found !== undefined, name);
  return found;
}

function list(value: unknown, max: number, name: string): unknown[] {
  requireField(Array.isArray(value) && value.length <= max, name);
  return value;
}

function deliveryOf(value: unknown) {
  const { assetPrefix, csp } = fields(value, 'delivery');
  requireField(assetPrefix === null || assetPrefixProblem(assetPrefix) === null, 'delivery.assetPrefix');
  return { assetPrefix: assetPrefix as string | null, csp: choice(csp, CSP_MODES, 'delivery.csp') };
}

function blocksOf(value: unknown) {
  if (value === null) return null;
  const { entry, contract, eventPrefix } = fields(value, 'blocks');
  const blocks = parseBlocksEntry({ entry, contract, eventPrefix });
  requireField(blocks, 'blocks');
  return blocks;
}

function checkedText(value: unknown, name: string, problem: (text: string) => string | null): string {
  requireField(typeof value === 'string' && problem(value) === null, name);
  return value;
}

function themeOf(value: unknown) {
  if (typeof value === 'string') return checkedText(value, 'head.themeColor', themeColorProblem);
  const colors = fields(value, 'head.themeColor');
  const result: Record<string, string> = {};
  for (const key of ['light', 'dark']) {
    if (key in colors) result[key] = checkedText(colors[key], 'head.themeColor', themeColorProblem);
  }
  requireField(Object.keys(colors).length, 'head.themeColor');
  return result;
}

function headOf(value: unknown): SiteConfig['head'] {
  if (value === null) return null;
  const head = fields(value, 'head');
  requireField(Object.keys(head).length, 'head');
  const result: NonNullable<SiteConfig['head']> = {};
  for (const key of ['icon', 'appleTouchIcon', 'image'] as const) {
    if (!(key in head)) continue;
    result[key] = checkedText(head[key], `head.${key}`, (s) => headFileProblem(s, HEAD_FILE_TYPES[key]));
  }
  if ('siteName' in head) result.siteName = checkedText(head.siteName, 'head.siteName', siteNameProblem);
  if ('themeColor' in head) result.themeColor = themeOf(head.themeColor);
  return Object.keys(result).length ? result : null;
}

function chromeOf(value: unknown) {
  if (value === null) return null;
  const chrome = fields(value, 'chrome');
  requireField(Object.keys(chrome).length, 'chrome');
  const result: Record<string, string> = {};
  for (const key of CHROME_SLOTS) {
    if (key in chrome) result[key] = checkedText(chrome[key], `chrome.${key}`, chromePathProblem);
  }
  return Object.keys(result).length ? result : null;
}

function languagesOf(value: unknown): LanguageSettings {
  const data = fields(value, 'languages');
  const at = choice(data.at, ['start', 'end'] as const, 'languages.at');
  const paths = new Set<string>();
  const tags = new Set<string>();
  const folders = list(data.folders, LANGUAGE_FOLDERS_LIMIT, 'languages.folders').map((item) => {
    const entry = fields(item, 'languages.folders');
    const folder = checkedText(entry.folder, 'languages.folder', folderProblem);
    const saved = fields(entry.audience, 'languages.audience');
    const { audience } = readAudienceTag(saved.tag);
    requireField(audience && audience.tag === saved.tag, 'languages.tag');
    requireField(audience.language === saved.language && audience.script === saved.script, 'languages.audience');
    requireField(!paths.has(folder) && !tags.has(audience.tag), 'languages.folders');
    paths.add(folder);
    tags.add(audience.tag);
    return { folder, audience };
  });
  requireField(folders.length >= 2, 'languages.folders');
  const tag = data.default;
  requireField(tag === null || (typeof tag === 'string' && tags.has(tag)), 'languages.default');
  return { at, folders, default: tag };
}

function redirectsOf(value: unknown) {
  const tables = list(value, REDIRECT_SOURCE_LIMIT, 'redirects');
  const seen = new Set<string>();
  requireField(tables.length, 'redirects');
  return tables.map((item) => {
    const { source, path, tab } = fields(item, 'redirects');
    const table = redirectSource(source, path, tab);
    requireField(table, 'redirects');
    const key = JSON.stringify(table);
    requireField(!seen.has(key), 'redirects');
    seen.add(key);
    return table;
  });
}

function readersOf(value: unknown): ReadersSetting {
  const { right } = fields(value, 'readers');
  requireField(rightProblem(right) === null, 'readers.right');
  return { right: right as string };
}

class UnsupportedReader extends Error {}

/** The level the release asks for; thrown when it is above `supported`, the level of whoever reads it. */
export function requiredSettingsReader(
  release: { site_settings?: unknown },
  supported: number = SETTINGS_READER_LEVEL,
): number {
  if (!Object.hasOwn(release, 'site_settings')) return 1;
  const level = fields(release.site_settings, 'record').min_reader;
  requireField(typeof level === 'number' && Number.isSafeInteger(level) && level > 0, 'min_reader');
  if (level > supported) {
    throw new UnsupportedReader(
      `site_settings.min_reader requires level ${level}. This reader supports level ${supported}. ` +
        'Update the publisher and every serving listener before trying again.',
    );
  }
  return level;
}

// Level 1 may accept more over time, never less. Tighten source checks separately if a shared rule
// would reject stored values. The fixed level 1 record in settings-record.test.js pins those examples.
// Writers must raise min_reader for releases that use a value an existing level 1 reader rejects.
function decode(value: unknown): SiteConfig {
  const record = fields(value, 'record');
  requireField(record.version === 1, 'version');
  const data = fields(record.config, 'config');
  const { authoring, pageImage } = data;
  const headFields = list(data.headFields, SITE_CONFIG_LIMITS.headFields, 'headFields').map((name) =>
    checkedText(name, 'headFields', headFieldProblem),
  );
  requireField(new Set(headFields).size === headFields.length, 'headFields');
  const config: SiteConfig = {
    authoring: authoring === null ? null : choice(authoring, AUTHORING_DIALECTS, 'authoring'),
    pageImage: pageImage === null ? null : choice(pageImage, PAGE_IMAGE_SETTINGS, 'pageImage'),
    delivery: deliveryOf(data.delivery),
    externalLinks: list(data.externalLinks, SITE_CONFIG_LIMITS.externalLinks, 'externalLinks').map((glob) =>
      checkedText(glob, 'externalLinks', globProblem),
    ),
    headFields,
    head: headOf(data.head),
    chrome: chromeOf(data.chrome),
    blocks: blocksOf(data.blocks),
  };
  if ('sitemap' in data) {
    const { target } = fields(data.sitemap, 'sitemap');
    config.sitemap = { target: checkedText(target, 'sitemap.target', sitemapSettingTargetProblem) };
  }
  if ('languages' in data) config.languages = languagesOf(data.languages);
  if ('redirects' in data) config.redirects = redirectsOf(data.redirects);
  if ('readers' in data) config.readers = readersOf(data.readers);
  return config;
}

type InvalidSettings = (message: string, reason?: 'unsupported') => Error;

/** Only a verified record without site_settings selects the legacy reader. */
export function verifiedCodeSettings(
  id: string,
  value: unknown,
  invalid: InvalidSettings,
  supported: number = SETTINGS_READER_LEVEL,
) {
  let actual: string;
  try {
    actual = codeReleaseId(value);
  } catch {
    throw invalid('the record including site_settings is not canonical');
  }
  if (actual !== id) throw invalid('the record does not hash to its ID (including site_settings)');
  const record = trustRecord('code-release', value);
  const files = record?.files;
  if (record?.schema !== 'code-release/1' || !files || typeof files !== 'object' || Array.isArray(files))
    throw invalid('not a code-release/1 record');
  try {
    const minReader = requiredSettingsReader(record, supported);
    const settings = Object.hasOwn(record, 'site_settings') ? decode(record.site_settings) : null;
    // A lower level would let a reader answer that does not know closed blocks.
    requireField(!settings?.readers || minReader >= READERS_LEVEL, 'min_reader');
    return { record, settings, minReader };
  } catch (error) {
    if (error instanceof UnsupportedReader) throw invalid(error.message, 'unsupported');
    throw invalid(error instanceof Error ? error.message : 'invalid site_settings');
  }
}

// What a code release decides about the public addresses of a site: which pages are headers and footers, where its
// indexes and its sitemap are served, whether it has an icon, and its access rules. From its record, its shell, its
// query.yaml and its access.yaml, each read once. A code release is named by the digest of its record, and the record
// lists the digest of each file: whatever does not match is damage, and never "the code has no such file".
import { ACCESS_FILE, type AccessConfig } from '@foliwake/release-formats/access';
import { QUERY_FILE, type QueryConfig, parseQueryConfig } from '@foliwake/release-formats/query';
import type { SiteChrome } from '@foliwake/release-formats/site-chrome';
import { SITE_FILE, parseSiteConfig } from '@foliwake/release-formats/site-config';
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';
import { type SiteHead, faviconFile } from '@foliwake/release-formats/site-head';
import { checkAccessFile } from '@foliwake/origin/route-access';

import { type CodeReleaseId, type CodeReleaseRecord, codeFileKey, codeReleaseId } from '../../publish/records.js';
import { digestBytes } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { chromeIn, requireShell } from '../shell-chrome.js';

export interface CodeFacts {
  chrome: SiteChrome | null;
  hasIcon: boolean;
  /** Null: the code has no query.yaml, and so no index. */
  query: QueryConfig | null;
  /** Its access rules, with the digest of their file; null: it has none. */
  access: { digest: string; config: AccessConfig } | null;
}

type Files = CodeReleaseRecord['files'];

const damaged = (what: string) => new Error(`the ${what} of the code release is damaged`);

/** The bytes of a file the record lists, and the digest it must have; null: it lists none. */
async function readListed(store: Pick<Store, 'get'>, code: string, files: Files, name: string) {
  if (!Object.hasOwn(files, name)) return null;
  const object = await store.get(codeFileKey(code as CodeReleaseId, name));
  if (object.status !== 'ok' || digestBytes(object.body) !== files[name]) throw damaged(name);
  return { body: object.body, digest: files[name] };
}

async function readQuery(store: Pick<Store, 'get'>, code: string, files: Files): Promise<QueryConfig | null> {
  const file = await readListed(store, code, files, QUERY_FILE);
  if (file === null) return null;
  const { config } = parseQueryConfig(file.body);
  if (config === undefined) throw damaged(QUERY_FILE);
  return config;
}

async function readAccess(store: Pick<Store, 'get'>, code: string, files: Files): Promise<CodeFacts['access']> {
  const file = await readListed(store, code, files, ACCESS_FILE);
  if (file === null) return null;
  const { config } = checkAccessFile(file.body, file.digest);
  if (config === undefined) throw damaged(ACCESS_FILE);
  return { digest: file.digest, config };
}

/** The facts of a code release; rejects when one of its records cannot be read, or is damaged. */
export async function readCodeFacts(store: Pick<Store, 'get'>, code: string): Promise<CodeFacts> {
  const { record, shell } = await requireShell(store, code);
  if (codeReleaseId(record) !== code) throw damaged('record');
  const { files, shell: file } = record as unknown as CodeReleaseRecord; // the record its own ID names
  if (digestBytes(shell.body) !== files[file]) throw damaged('shell file');
  return {
    chrome: chromeIn(shell.value),
    hasIcon: faviconFile((shell.value.head ?? null) as SiteHead | null) !== null,
    query: await readQuery(store, code, files),
    access: await readAccess(store, code, files),
  };
}

/**
 * The `sitemap` of a code release's site.yaml; null: it asks for none. Apart from the facts, because only a comparison
 * with a live release that has a sitemap needs it. Rejects as readCodeFacts does.
 */
export async function readSitemapSetting(store: Pick<Store, 'get'>, code: string): Promise<SitemapSetting | null> {
  const { record } = await requireShell(store, code);
  if (codeReleaseId(record) !== code) throw damaged('record');
  const { files } = record as unknown as CodeReleaseRecord;
  const file = await readListed(store, code, files, SITE_FILE);
  if (file === null) return null;
  const { config } = parseSiteConfig(file.body);
  if (config === undefined) throw damaged(SITE_FILE);
  return config.sitemap ?? null;
}

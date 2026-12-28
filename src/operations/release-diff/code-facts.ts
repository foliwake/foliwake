// What a code release decides about the public addresses of a site: which pages are headers and footers, where its
// indexes and its sitemap are served, whether it has an icon, and its access rules. From its record, its shell and its
// query.yaml, each read once.
import { ACCESS_FILE } from '@foliwake/release-formats/access';
import { QUERY_FILE, type QueryConfig, parseQueryConfig } from '@foliwake/release-formats/query';
import type { SiteChrome } from '@foliwake/release-formats/site-chrome';
import { type SiteHead, faviconFile } from '@foliwake/release-formats/site-head';

import { type CodeReleaseId, codeFileKey } from '../../publish/records.js';
import { digestBytes } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { chromeIn, requireShell } from '../shell-chrome.js';

export interface CodeFacts {
  chrome: SiteChrome | null;
  hasIcon: boolean;
  /** Null: the code has no query.yaml, and so no index and no sitemap. */
  query: QueryConfig | null;
  /** The digest of its access rules; null: it has none. */
  access: string | null;
}

type Files = Readonly<Record<string, unknown>>;

const digestIn = (files: Files, name: string): string | null => {
  const digest = Object.hasOwn(files, name) ? files[name] : null;
  return typeof digest === 'string' ? digest : null;
};

async function readQuery(store: Pick<Store, 'get'>, code: string, files: Files): Promise<QueryConfig | null> {
  const digest = digestIn(files, QUERY_FILE);
  if (digest === null) return null;
  const object = await store.get(codeFileKey(code as CodeReleaseId, QUERY_FILE));
  const isWhole = object.status === 'ok' && digestBytes(object.body) === digest;
  const config = isWhole ? parseQueryConfig(object.body).config : undefined;
  if (config === undefined) throw new Error(`${QUERY_FILE} of the code release cannot be read`);
  return config;
}

/** The facts of a code release; rejects when one of its records cannot be read. */
export async function readCodeFacts(store: Pick<Store, 'get'>, code: string): Promise<CodeFacts> {
  const { files, shell } = await requireShell(store, code);
  return {
    chrome: chromeIn(shell),
    hasIcon: faviconFile((shell.head ?? null) as SiteHead | null) !== null,
    query: await readQuery(store, code, files),
    access: digestIn(files, ACCESS_FILE),
  };
}

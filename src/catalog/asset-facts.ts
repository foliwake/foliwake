// An item as a binding takes it (docs/contracts/media-catalog.md §7.1): its id, its current version and its alt text.
// One shape for every way to an item: the catalog's own state, or a server's answer in a working folder.
import { SHELL_LANG } from '@foliwake/release-formats/constants';

import type { AssetVersion, BoundAsset } from '../content/page-assets.js';
import type { AltText, CatalogItem } from './journal/types.js';

export interface AssetFacts {
  id: string;
  path: string;
  /** The current version's number. */
  n: number;
  version: AssetVersion;
  alt: AltText | null;
  /** It is in the trash: no page may newly show it. */
  isTrashed: boolean;
}

/** The file of one version of an item. */
export type VersionFile = Pick<AssetVersion, 'sha256' | 'ext'> & { n: number };

/** The most versions of one item an answer about names tells: with the most names of one, that bounds the answer. */
export const HISTORY_MAX = 50;

/** The files of the newest versions of an item, the oldest first, and whether those are all. */
export function historyOf({ versions }: CatalogItem): { versions: VersionFile[]; versionsComplete: boolean } {
  const newest = versions.slice(-HISTORY_MAX).map(({ n, sha256, ext }) => ({ n, sha256, ext }));
  return { versions: newest, versionsComplete: newest.length === versions.length };
}

export function factsOf(item: CatalogItem): AssetFacts {
  const { id, path, kind, fields, current: n, state } = item;
  const { sha256, ext, bytes, class: keyClass, original } = item.versions.find((version) => version.n === n)!;
  const version = { sha256, ext, kind, bytes, class: keyClass, ...(original === undefined ? {} : { original }) };
  return { id, path, n, version, alt: fields.alt ?? null, isTrashed: state === 'trashed' };
}

/** The alt text in the page's language, then its primary subtag, then the site's default language; else null. */
export function altIn(alt: AltText | null, language: string): string | null {
  if (alt === null || typeof alt === 'string') return alt;
  const primary = language.split('-')[0]!;
  const known = [language, primary, SHELL_LANG].find((each) => Object.hasOwn(alt, each));
  return known === undefined ? null : alt[known]!;
}

export const boundTo = ({ id, n, version, alt }: AssetFacts): BoundAsset => ({
  kind: 'bound',
  item: id,
  n,
  version,
  alt: (language) => altIn(alt, language),
});

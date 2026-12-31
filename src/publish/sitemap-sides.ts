// What the sitemap of a pair of content and code depends on, read from the store. The rules of a code release are read
// and checked once: a code release never changes.
import { ACCESS_FILE } from '@foliwake/release-formats/access';
import { type AccessRules, accessRulesOf } from '@foliwake/release-formats/advertised';
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';

import type { Digest } from '../shared/canonical.js';
import { StoreError } from '../store/errors.js';
import type { CompilationCode } from './compilation-code.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import { type CodeReleaseId, type ContentReleaseRecord, codeFileKey, codeReleaseKey } from './records.js';
import type { SitemapSide } from './sitemap-build.js';
import type { LiveSitemap } from './sitemap-wider.js';

/** A pair of content and code. `setting`: its `sitemap` line, when the caller has read the code. */
export interface Pair {
  code: CodeReleaseId;
  entries: ContentReleaseRecord['entries'];
  setting?: SitemapSetting | null | undefined;
}

export interface SideSteps extends Pick<CompilationCode, 'chromeOf' | 'sitemapOf'> {
  closedWithoutRules: boolean;
}

interface StoredRules {
  access: AccessRules;
  accessDigest: Digest | null;
}

/** Damage of what is stored, which stays until somebody acts; not a store that cannot answer now. */
const isDamage = (error: unknown): boolean =>
  error instanceof PublishError || (error instanceof StoreError && error.kind === 'integrity');

export function sitemapSides({ store, readRecord }: Pick<PublisherCore, 'store' | 'readRecord'>, steps: SideSteps) {
  const { chromeOf, sitemapOf, closedWithoutRules } = steps;
  const known = new Map<CodeReleaseId, StoredRules>();

  async function readRules(code: CodeReleaseId): Promise<StoredRules> {
    const { files } = await readRecord('code-release', codeReleaseKey(code));
    const accessDigest = Object.hasOwn(files, ACCESS_FILE) ? files[ACCESS_FILE]! : null;
    // A store that cannot answer throws here: only an object that is not there is a missing file.
    const object = accessDigest === null ? null : await store.get(codeFileKey(code, ACCESS_FILE));
    return { accessDigest, access: accessRulesOf(accessDigest, object?.status === 'ok' ? object.body : null) };
  }

  async function rulesOf(code: CodeReleaseId): Promise<StoredRules> {
    const found = known.get(code) ?? (await readRules(code));
    if (found.access.state !== 'unreadable') known.set(code, found);
    return found;
  }

  /** The side of a pair; null: its code asks for no sitemap. */
  async function sideOf({ code, entries, setting }: Pair): Promise<SitemapSide | null> {
    const asked = setting === undefined ? await sitemapOf(code) : setting;
    if (asked === null) return null;
    return { setting: asked, entries, ...(await rulesOf(code)), chrome: await chromeOf(code), closedWithoutRules };
  }

  /**
   * What live shows now, for the question of a rollback. Files made for another address than the site has now are not
   * shown to anybody. Null: it cannot be known, because the code of live is damaged.
   */
  async function liveSitemapOf(
    { srId, sr, cr }: Pick<LiveState, 'srId' | 'sr' | 'cr'>,
    origin: string | null,
  ): Promise<LiveSitemap | null> {
    const files = sr.sitemap_files;
    const isShown = files?.manifest !== undefined && files.origin === origin;
    const live = { id: srId, entries: cr.entries };
    if (!isShown) return { ...live, sitemap: null };
    try {
      const sitemap = await sideOf({ code: sr.code_release, entries: cr.entries });
      return sitemap?.access.state === 'unreadable' ? null : { ...live, sitemap };
    } catch (error) {
      if (isDamage(error)) return null;
      throw error;
    }
  }

  return { sideOf, liveSitemapOf };
}

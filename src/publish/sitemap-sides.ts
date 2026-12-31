// What the sitemap of a pair of content and code depends on, read from the store.
import { ACCESS_FILE } from '@foliwake/release-formats/access';
import { type AccessRules, accessRulesOf } from '@foliwake/release-formats/advertised';
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';

import type { Digest } from '../shared/canonical.js';
import type { CompilationCode } from './compilation-code.js';
import type { PublishIntent } from './db.js';
import type { PublisherCore } from './publisher-core.js';
import { type CodeReleaseId, type ContentReleaseRecord, codeFileKey, codeReleaseKey } from './records.js';
import type { SitemapSide } from './sitemap-build.js';

export interface SideSteps extends Pick<CompilationCode, 'chromeOf' | 'sitemapOf'> {
  closedWithoutRules: boolean;
}

/** The declared access.yaml as the store has it now. */
export interface StoredRules {
  access: AccessRules;
  accessDigest: Digest | null;
}

export function sitemapSides({ store, readRecord }: PublisherCore, steps: SideSteps) {
  const { chromeOf, closedWithoutRules } = steps;
  // By operation: another one looks at the store again, also with the same publisher.
  const known = new WeakMap<PublishIntent, Map<CodeReleaseId, StoredRules>>();

  async function readRules(code: CodeReleaseId): Promise<StoredRules> {
    const { files } = await readRecord('code-release', codeReleaseKey(code));
    const accessDigest = Object.hasOwn(files, ACCESS_FILE) ? files[ACCESS_FILE]! : null;
    // A store that cannot answer throws here: only an object that is not there is a missing file.
    const object = accessDigest === null ? null : await store.get(codeFileKey(code, ACCESS_FILE));
    return { accessDigest, access: accessRulesOf(accessDigest, object?.status === 'ok' ? object.body : null) };
  }

  async function rulesOf(intent: PublishIntent, code: CodeReleaseId): Promise<StoredRules> {
    const rules = known.get(intent) ?? new Map<CodeReleaseId, StoredRules>();
    const found = rules.get(code) ?? (await readRules(code));
    known.set(intent, rules.set(code, found));
    return found;
  }

  /** The side of a pair whose code asks for the sitemap `setting`. */
  async function sideOf(
    intent: PublishIntent,
    setting: SitemapSetting,
    code: CodeReleaseId,
    entries: ContentReleaseRecord['entries'],
  ): Promise<SitemapSide> {
    const rules = await rulesOf(intent, code);
    return { setting, entries, ...rules, chrome: await chromeOf(code), closedWithoutRules };
  }

  return { sideOf, readRules };
}

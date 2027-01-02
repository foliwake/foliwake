// The rules of a whole-site migration that need nothing of
// the publisher's state: its page set, what its code must be, and how its result reads.
import { assertComponentsDeclared, assertTemplateRules, type CodeArtifact } from './code.js';
import { PublishError } from './errors.js';
import { type ContentEntry, type ContentReleaseRecord, type SiteReleaseRecord, HTML_CONTRACT } from './records.js';
import { readerCodeOf, refuseReaderPages } from './reader-rules.js';
import { withoutProblems } from './release-problems.js';
import { isPageIdList } from './request-checks.js';

export function checkPageList(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  if (!isPageIdList(value)) throw new PublishError('PUBLISH_BAD_REQUEST', `\`${name}\` must be an array of page IDs.`);
  return [...new Set(value)];
}

// Every live page unless removed, plus the additions. Anything else in the sources stays out.
export function migrationPageSet(
  live: { cr: ContentReleaseRecord },
  add: readonly string[],
  remove: readonly string[],
): string[] {
  const livePages = Object.values(live.cr.entries).map((entry) => entry.page_id);
  const onLive = new Set(livePages);
  const removed = new Set(remove);
  for (const pageId of remove) {
    if (!onLive.has(pageId))
      throw new PublishError('PUBLISH_NOT_LIVE', `Page "${pageId}" is not live, so a migration cannot remove it.`);
  }
  for (const pageId of add) {
    if (onLive.has(pageId))
      throw new PublishError(
        'PUBLISH_BAD_REQUEST',
        `Page "${pageId}" is live: a migration rebuilds it anyway, so it cannot be added.`,
      );
  }
  return [...livePages.filter((pageId) => !removed.has(pageId)), ...add].sort();
}

export function refuseOtherContractCode(artifact: CodeArtifact): void {
  if (artifact.record.html_contract === HTML_CONTRACT) return;
  throw new PublishError(
    'INCOMPATIBLE_HTML_CONTRACT',
    `Code release ${artifact.id} supports html_contract ${artifact.record.html_contract}; ` +
      `this engine compiles pages for ${HTML_CONTRACT}.`,
  );
}

// The pair against each other, whatever the numbers say: the code must declare what the pages use. `entries`: all of
// the release. Pages with problems are shown in a preview, where the code cannot have what they use, and are refused by
// the commit; the rule of closed pages holds for them too.
export function assertMigrationPair(entries: Readonly<Record<string, ContentEntry>>, artifact: CodeArtifact): void {
  const pages = Object.values(entries);
  const sound = withoutProblems(entries, pages);
  assertComponentsDeclared(sound === entries ? pages : Object.values(sound), artifact.descriptor, artifact.id);
  assertTemplateRules(sound, artifact.templates, artifact.id);
  refuseReaderPages(entries, readerCodeOf(artifact), pages);
}

export function describeMigration(
  pageCount: number,
  removed: readonly string[],
  added: readonly string[],
  leftOut: readonly string[],
): string {
  const parts = [`${pageCount} page(s) built.`];
  if (removed.length > 0) parts.push(`Removed from the site: ${removed.join(', ')}.`);
  if (added.length > 0) parts.push(`New on the site: ${added.join(', ')}.`);
  if (leftOut.length > 0) parts.push(`In the sources but not selected, so not part of it: ${leftOut.join(', ')}.`);
  return parts.join(' ');
}

export function refuseUnequalContracts(
  reviewed: { sr: SiteReleaseRecord; cr: ContentReleaseRecord },
  artifact: CodeArtifact,
): void {
  const versions = new Set([reviewed.sr.html_contract, reviewed.cr.html_contract, artifact.record.html_contract]);
  if (versions.size === 1) return;
  throw new PublishError(
    'INCOMPATIBLE_HTML_CONTRACT',
    `The reviewed pair does not agree on html_contract: ${[...versions].join(', ')}. Live is unchanged.`,
  );
}

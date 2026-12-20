// Warnings (never refusals) for live pages compiled with a site block definition or an inline
// reference table (content-components.md §3.7) that the code they will be served with changes or
// no longer has. The engine records definitions, not JavaScript: making new code work with HTML
// compiled from older definitions is the site developer's job; these say which pages that concerns.
// The block warnings moved here out of code.ts.
import type { BlockPack } from '../content/pack.js';
import type { ReferenceTables } from '../content/references.js';
import type { CodeReleaseId, ContentEntry } from './records.js';

/** Pages listed by ID in one definition warning; `page_count` has them all. */
export const WARNING_PAGES = 20;

/**
 * A live page set compiled with a site block definition (or reference table) that the target code
 * changes (`new_signature` its definition) or no longer has (null). Stored on the operation and
 * returned with its result, also after recovery.
 */
export interface BlockDefinitionWarning {
  code:
    | 'BLOCKS_DEFINITION_CHANGED'
    | 'BLOCKS_DEFINITION_REMOVED'
    | 'REFERENCES_TABLE_CHANGED'
    | 'REFERENCES_TABLE_REMOVED'
    | 'COLLECTION_CONFIG_CHANGED'
    | 'COLLECTION_NEEDS_SYNC';
  /** the block; REFERENCES_*: the reference kind; COLLECTION_*: the collection */
  block: string;
  /** the code the pages are (or will be) served with */
  code_release: CodeReleaseId;
  /** the definition signature the pages were compiled with; COLLECTION_*: the rules digest of their versions */
  old_signature: string;
  new_signature: string | null;
  page_count: number;
  /** sorted page IDs, at most WARNING_PAGES */
  pages: string[];
  /** display text generated from the fields above */
  message: string;
}

type WarnedEntry = Pick<ContentEntry, 'page_id' | 'metadata'>;

/** The pages compiled with one recorded signature of one block (or kind) that the target code lacks. */
interface SignatureGroup {
  name: string;
  /** the signature the pages were compiled with */
  signature: string;
  /** the target code's signature; null: it has none */
  current: string | null;
  pages: Set<string>;
}

/** The pages of a group as a warning lists them. */
export interface PageListing {
  count: number;
  listed: string[];
  /** the listed IDs for the message, with "and N more" when there are more */
  named: string;
}

function short(signature: string): string {
  return signature.slice(0, 12);
}

const MESSAGES = {
  blockRemoved: (cdId: CodeReleaseId, { name, signature }: SignatureGroup, { count, named }: PageListing) =>
    `Code release ${cdId} has no definition of block "${name}"; ${count} live page(s) compiled with definition ` +
    `${short(signature)} keep their HTML, and republishing them fails until a definition returns: ${named}.`,
  blockChanged: (cdId: CodeReleaseId, { name, signature }: SignatureGroup, current: string, pages: PageListing) =>
    `Code release ${cdId} changes the definition of block "${name}" (${short(signature)} → ${short(current)}); ` +
    `${pages.count} live page(s) keep HTML compiled with the old one until republished: ${pages.named}.`,
  tableRemoved: (cdId: CodeReleaseId, { name, signature }: SignatureGroup, { count, named }: PageListing) =>
    `Code release ${cdId} has no reference table references/${name}.json; ${count} live page(s) compiled with ` +
    `table ${short(signature)} keep their HTML, and republishing them reports their \`${name}:\` references ` +
    `as plain code: ${named}.`,
  tableChanged: (cdId: CodeReleaseId, { name, signature }: SignatureGroup, current: string, pages: PageListing) =>
    `Code release ${cdId} changes the reference table references/${name}.json ` +
    `(${short(signature)} → ${short(current)}); ${pages.count} live page(s) keep HTML compiled with the old one ` +
    `until republished: ${pages.named}.`,
};

/**
 * Warnings for entries compiled against site block definitions that `pack` (the code they will be
 * served with) changes or no longer has: one per block and recorded signature. Entries without
 * `metadata.blocks` (no site blocks, or compiled before they were recorded) are not reported.
 */
export function blockDefinitionWarnings(
  entries: Iterable<WarnedEntry>,
  pack: BlockPack | null,
  cdId: CodeReleaseId,
): BlockDefinitionWarning[] {
  const currentOf = (block: string) => pack?.blocks.get(block)?.signature ?? null;
  return changedSignatures(entries, (entry) => entry.metadata?.blocks, currentOf).map((group) => {
    const pages = pageListing(group);
    if (group.current === null) {
      return warning('BLOCKS_DEFINITION_REMOVED', group, cdId, pages, MESSAGES.blockRemoved(cdId, group, pages));
    }
    const message = MESSAGES.blockChanged(cdId, group, group.current, pages);
    return warning('BLOCKS_DEFINITION_CHANGED', group, cdId, pages, message);
  });
}

/**
 * The same for inline reference tables: one warning per kind and recorded table signature. Entries
 * without `metadata.references` (no references, or compiled before they were recorded) are not
 * reported. In the warning, `block` names the reference kind.
 */
export function referenceTableWarnings(
  entries: Iterable<WarnedEntry>,
  tables: ReferenceTables | null,
  cdId: CodeReleaseId,
): BlockDefinitionWarning[] {
  const currentOf = (kind: string) => tables?.get(kind)?.signature ?? null;
  return changedSignatures(entries, (entry) => entry.metadata?.references, currentOf).map((group) => {
    const pages = pageListing(group);
    if (group.current === null) {
      return warning('REFERENCES_TABLE_REMOVED', group, cdId, pages, MESSAGES.tableRemoved(cdId, group, pages));
    }
    const message = MESSAGES.tableChanged(cdId, group, group.current, pages);
    return warning('REFERENCES_TABLE_CHANGED', group, cdId, pages, message);
  });
}

/** Block warnings, then reference table warnings, for entries served with other code than they were compiled with. */
export function codeChangeWarnings(
  entries: Iterable<WarnedEntry>,
  pack: BlockPack | null,
  tables: ReferenceTables | null,
  cdId: CodeReleaseId,
): BlockDefinitionWarning[] {
  return [...blockDefinitionWarnings(entries, pack, cdId), ...referenceTableWarnings(entries, tables, cdId)];
}

// Groups the recorded signatures (`recorded`: name → signature of an entry) that differ from the
// target code's (`currentOf`), sorted by name, then signature.
function changedSignatures(
  entries: Iterable<WarnedEntry>,
  recorded: (entry: WarnedEntry) => Readonly<Record<string, string>> | undefined,
  currentOf: (name: string) => string | null,
): SignatureGroup[] {
  const groups = new Map<string, SignatureGroup>();
  for (const entry of entries) {
    for (const [name, signature] of Object.entries(recorded(entry) ?? {})) {
      const current = currentOf(name);
      if (current === signature) continue;
      const key = `${name} ${signature}`;
      const group = groups.get(key) ?? { name, signature, current, pages: new Set<string>() };
      group.pages.add(entry.page_id);
      groups.set(key, group);
    }
  }
  return [...groups.values()].sort(byNameThenSignature);
}

function byNameThenSignature(a: SignatureGroup, b: SignatureGroup): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.signature < b.signature ? -1 : 1;
}

function pageListing(group: SignatureGroup): PageListing {
  return listPages(group.pages);
}

/** Pages as a warning lists them: sorted, at most WARNING_PAGES by ID, and how many more. */
export function listPages(pages: Iterable<string>): PageListing {
  const sorted = [...new Set(pages)].sort();
  const listed = sorted.slice(0, WARNING_PAGES);
  const more = sorted.length - listed.length;
  return { count: sorted.length, listed, named: listed.join(', ') + (more > 0 ? ` and ${more} more` : '') };
}

function warning(
  code: BlockDefinitionWarning['code'],
  group: SignatureGroup,
  cdId: CodeReleaseId,
  pages: PageListing,
  message: string,
): BlockDefinitionWarning {
  return {
    code,
    block: group.name,
    code_release: cdId,
    old_signature: group.signature,
    new_signature: group.current,
    page_count: pages.count,
    pages: pages.listed,
    message,
  };
}

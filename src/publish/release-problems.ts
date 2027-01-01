// Release stays strict (src/content/block-problems.ts): a reviewed preview whose pages show a
// block the code cannot build as a problem box never goes live as it is.
import type { ContentEntry } from './records.js';
import { PublishError } from './errors.js';

type Entries = Readonly<Record<string, ContentEntry>>;

const hasProblems = ({ metadata }: ContentEntry): boolean => (metadata.problems ?? []).length > 0;

/**
 * The entries without soft-check problems (the code's rules apply to these; the others never go live). `pages`: the
 * entries as a list, when the caller has it. A release without problems is given back as it is: one look at each page.
 */
export function withoutProblems(entries: Entries, pages: readonly ContentEntry[] = Object.values(entries)): Entries {
  if (!pages.some(hasProblems)) return entries;
  return Object.fromEntries(Object.entries(entries).filter(([, entry]) => !hasProblems(entry)));
}

export function refuseEntriesWithProblems(entries: Readonly<Record<string, ContentEntry>>): void {
  const pages = Object.values(entries).filter((entry) => (entry.metadata.problems ?? []).length > 0);
  if (pages.length === 0) return;
  const named = pages.map((entry) => `${entry.page_id} (${(entry.metadata.problems ?? []).join(', ')})`).join('; ');
  throw new PublishError('PUBLISH_CONTENT_INVALID', `The reviewed preview shows blocks the code cannot build, so it cannot go live: ${named}. Fix the pages or the code, prepare again and review it. Live is unchanged.`);
}

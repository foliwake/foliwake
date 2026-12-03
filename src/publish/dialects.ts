// The effective dialect of a page is a compile input (spec "sections of a page", Authoring).
// An entry records it, and it is compared before the entry is kept in a new release: changing
// the default can produce identical HTML, and `compiled_with` exists only on some pages.
import type { PageResult } from '../content/index.js';
import type { ContentEntry } from './records.js';

/** What the entries of one operation's content root are compared against. */
export interface DialectBasis {
  /** The default of the code this operation compiles with. */
  site_default: string | null;
  /** The effective dialect of every page of the content root, by page ID. */
  page_dialects: Record<string, string | null>;
}

export function dialectBasisOf(pages: readonly PageResult[], siteDefault: string | null): DialectBasis {
  const pageDialects: Record<string, string | null> = {};
  for (const page of pages) {
    if (page.id !== null) pageDialects[page.id] = page.namedDialect ?? siteDefault;
  }
  return { site_default: siteDefault, page_dialects: pageDialects };
}

/** Whether a kept entry's dialect differs from what this code and content root give its page, or cannot be shown to agree. */
export function entryDialectChanged(entry: ContentEntry, basis: DialectBasis): boolean {
  const hasSource = Object.hasOwn(basis.page_dialects, entry.page_id);
  const effective = hasSource ? basis.page_dialects[entry.page_id] : basis.site_default;
  // Every entry records its dialect (null for none); an entry without the record never agrees.
  return entry.metadata.authoring !== effective;
}

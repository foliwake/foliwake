// What a preview says of blocks that its pages show as text (src/content/unread-blocks.ts). Other warnings of a page
// leave a trace on it; here the preview looks finished, and only the author can know that a block was meant.
import type { Diagnostic } from '../content/diagnostics.js';
import type { PageResult } from '../content/page.js';
import { UNREAD_BLOCK } from '../content/unread-blocks.js';
import type { PublishResult } from './publisher-types.js';
import type { PreparedEntry } from './snapshot.js';

/** At most this many are told as lines; the result has them all. */
const TOLD = 20;

/** The page's warnings of this kind, with the file as its source names it (the page was read from a pinned copy). */
export function unreadBlocksOf(page: Pick<PageResult, 'source' | 'diagnostics'>): Pick<PreparedEntry, 'unreadBlocks'> {
  const found = page.diagnostics.filter(({ code }) => code === UNREAD_BLOCK);
  return found.length === 0 ? {} : { unreadBlocks: found.map((each) => ({ ...each, file: page.source })) };
}

/** Adds the warnings of the prepared pages to the result of a preview that landed. */
export function noteUnreadBlocks(out: PublishResult, prepared: readonly PreparedEntry[]): void {
  const warnings: Diagnostic[] = prepared.flatMap(({ unreadBlocks = [] }) => unreadBlocks);
  if (warnings.length > 0) out.warnings = warnings;
}

/** The same as lines, for a client that shows text. */
export function unreadBlockLines({ warnings = [] }: PublishResult): string[] {
  const unread = warnings.filter(({ code }) => code === UNREAD_BLOCK);
  const lines = unread.slice(0, TOLD).map(({ file, line, message, fix }) => `${file}:${line}: ${message} ${fix ?? ''}`);
  const more = unread.length - lines.length;
  return more > 0 ? [...lines, `${more} more block(s) are shown as text; \`page check\` lists them all.`] : lines;
}

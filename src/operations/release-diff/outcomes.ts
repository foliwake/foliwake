// What live would be after each way this preview can go live, as far as public addresses go: its set of pages, and the
// code that decides about them. A page or an address is judged against these results, not against the preview alone,
// where a page may stand at another address than the one it keeps on live.
import type { PublicationCodeFacts } from '../../publish/publication-code.js';
import type { ContentEntry } from '../../publish/records.js';
import { type ChannelRelease, type PreviewChanges, pagesById } from '../preview-changes.js';
import type { CodeFacts } from './code-facts.js';

/**
 * - `pages`: the pages are published, live keeps its code;
 * - `new-code`: the pages go live together with the code that is not live yet;
 * - `migration`: the preview, which a migration made, is committed as it is.
 */
export type OutcomeName = 'pages' | 'new-code' | 'migration';

export type Entries = Readonly<Record<string, ContentEntry>>;

export interface Outcome {
  name: OutcomeName;
  entries: Entries;
  code: CodeFacts;
}

/** The facts of every code that a result may run. */
export interface CodesRead {
  live: CodeFacts;
  preview: CodeFacts;
  /** Null: no code waits, and none was named. */
  newCode: CodeFacts | null;
}

/** Live's pages with those sent in the place of their earlier versions; pages only on live stay. */
function withSent(live: ChannelRelease, preview: ChannelRelease, sent: PreviewChanges['pages']): Entries {
  const [onLive, inPreview] = [pagesById(live), pagesById(preview)];
  const entries = { ...live.cr.entries };
  for (const { id } of sent) delete entries[onLive.get(id)?.path ?? ''];
  for (const { id } of sent) {
    const { path, entry } = inPreview.get(id)!;
    entries[path] = entry;
  }
  return entries;
}

export interface OutcomesFrom {
  live: ChannelRelease;
  preview: ChannelRelease;
  /** The pages a publication sends. */
  sent: PreviewChanges['pages'];
  publication: PublicationCodeFacts;
  codes: CodesRead;
}

/** Every result this preview can lead to. */
export function outcomesOf({ live, preview, sent, publication, codes }: OutcomesFrom): Outcome[] {
  const entries = withSent(live, preview, sent);
  const outcomes: Outcome[] = [];
  if (publication.code !== 'pages-and-code') outcomes.push({ name: 'pages', entries, code: codes.live });
  if (codes.newCode !== null) outcomes.push({ name: 'new-code', entries, code: codes.newCode });
  if (preview.sr.preview_update === 'migration')
    outcomes.push({ name: 'migration', entries: preview.cr.entries, code: codes.preview });
  return outcomes;
}

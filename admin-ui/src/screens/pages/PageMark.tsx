// The proof mark in a page row's margin: one status per page, a vermilion caret with its word, and a tooltip
// that says in plain words what the mark means (owner's request). «Edited» (a newer version in the source,
// not in the preview yet) and «Data updated» (newer data from a table, or of a catalog picture, the page shows) have a dashed caret.
// Folder rows carry a count instead («3 to publish»), no caret.
//
// The tooltip shows on hover and while the row (or the mark) has keyboard focus; the row names it with
// aria-describedby, so a screen reader reads it with the row.
import type { PageAnswer } from '../../api/pages-types';
import { plural } from '../shared';

import { cn } from '@/lib/utils';

export type MarkKind = 'new' | 'changed' | 'moved' | 'edited' | 'data';

const WORD: Record<MarkKind, string> = {
  new: 'New',
  changed: 'Changed',
  moved: 'Moved',
  edited: 'Edited',
  data: 'Data updated',
};

/** What each mark means, in the words the owner would use. */
export function markMeaning(kind: MarkKind, livePath: string | null = null): string {
  switch (kind) {
    case 'new':
      return 'New: this page is in the preview but not on the live site yet. Publishing adds it.';
    case 'changed':
      return 'Changed: the preview of this page differs from the live site. Publishing replaces the live page.';
    case 'moved':
      return `Moved: this page has a new address in the preview${livePath ? ` (live: ${livePath})` : ''}. Publishing moves it.`;
    case 'edited':
      return 'Edited: the source has a newer version than the preview. Update the preview to see it here.';
    case 'data':
      return 'Data updated: a table or a catalog picture on this page changed since its preview. Update the preview to see it here.';
  }
}

type Marked = Pick<PageAnswer, 'status' | 'publishable' | 'edited'> & Partial<Pick<PageAnswer, 'dataUpdated'>>;

/**
 * A page's one mark: what publishing does to it, else a newer edit in the source, else newer data from a table or the media catalog;
 * null when unchanged.
 */
export function markOf(page: Marked, pending = false): MarkKind | null {
  if (page.publishable && (page.status === 'new' || page.status === 'changed' || page.status === 'moved')) {
    return page.status;
  }
  if (page.edited || pending) return 'edited';
  return page.dataUpdated ? 'data' : null;
}

/** The folder's roll-up meaning: how many pages beneath it publishing would change. */
export const folderMeaning = (toPublish: number) =>
  `${plural(toPublish, 'page')} in this folder ${toPublish === 1 ? 'differs' : 'differ'} from the live site.`;

const TIP = cn(
  'bg-foreground text-background pointer-events-none absolute top-full left-0 z-30 mt-1 hidden w-64',
  'rounded-md px-2.5 py-1.5 text-xs leading-snug font-normal shadow-md',
  'group-hover/mark:block group-focus-within/row:block',
);

function Caret({ dashed }: { dashed: boolean }) {
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 shrink-0" aria-hidden="true">
      <path
        d="M2.5 13L8 3l5.5 10"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray={dashed ? '3 2.5' : undefined}
      />
    </svg>
  );
}

/** The mark of a page row; `tipId` is what the row's aria-describedby points at. */
export function PageMark({ kind, livePath, tipId }: { kind: MarkKind; livePath: string | null; tipId: string }) {
  return (
    <span className="group/mark relative inline-flex" data-testid="page-mark" data-mark={kind}>
      <span className="text-mark inline-flex min-h-6 items-center gap-1 text-xs font-semibold">
        <Caret dashed={kind === 'edited' || kind === 'data'} />
        {WORD[kind]}
      </span>
      <span role="tooltip" id={tipId} className={TIP} data-testid="mark-tip">
        {markMeaning(kind, livePath)}
      </span>
    </span>
  );
}

/** A folder's roll-up in the margin: «3 to publish», without a caret. */
export function FolderMark({ toPublish, tipId }: { toPublish: number; tipId: string }) {
  if (toPublish === 0) return null;
  return (
    <span className="group/mark relative inline-flex" data-testid="folder-mark">
      <span className="text-mark inline-flex min-h-6 items-center text-xs font-semibold">{toPublish} to publish</span>
      <span role="tooltip" id={tipId} className={TIP}>
        {folderMeaning(toPublish)}
      </span>
    </span>
  );
}

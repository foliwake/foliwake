// Texts of a page shared by the drawer and its pending note: the edit waiting in the source, and the review
// links' wording (moved from the former list table).
import type { PendingChange, ReleasePage } from '../../api/types';
import { whenPrepared } from '../shared';

/** «newer in Drive · 14:21 · Anna» (row.pending): the page's file changed in the source after this preview. Plain text. */
export function pendingText(change: PendingChange, sourceShort: string): string {
  const when = change.modifiedAt ? whenPrepared(change.modifiedAt).replace(/^today at /, '') : null;
  const what = change.kind === 'removed' ? `removed in ${sourceShort}` : `newer in ${sourceShort}`;
  return [what, when, change.modifiedBy?.name].filter(Boolean).join(' · ');
}

/** The text of a review link: a shared part has no address of its own, so it opens a page that shows it. */
export function reviewLinkText(page: ReleasePage, channel: 'preview' | 'live'): string {
  if (page.shared) return channel === 'preview' ? 'How it looks on a page' : 'How it looks on live';
  const moved = page.state === 'moved' ? (channel === 'preview' ? ' (new)' : ' (old)') : '';
  return `Open ${channel}${moved}`;
}

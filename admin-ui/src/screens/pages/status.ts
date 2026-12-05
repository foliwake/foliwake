import type { ReleasePage } from '../../api/types';

export const STATUS: Record<
  ReleasePage['state'],
  { label: string; kind: 'good' | 'warning' | 'neutral' | 'info' | 'changed' }
> = {
  changed: { label: 'Changed', kind: 'changed' },
  new: { label: 'New page', kind: 'changed' },
  moved: { label: 'Address changed', kind: 'changed' },
  same: { label: 'Unchanged', kind: 'neutral' },
  'live-only': { label: 'Live only (not in preview)', kind: 'neutral' },
};

export const pageName = (page: ReleasePage) => page.title ?? page.path;

type Shared = NonNullable<ReleasePage['shared']>;

const SLOT_NAME: Record<Shared['slot'], string> = { header: 'Header', footer: 'Footer' };

/** «Header — on every page» for a shared part of the site; null for a page of its own. */
export const sharedLabel = (page: Pick<ReleasePage, 'shared'>): string | null =>
  page.shared ? `${SLOT_NAME[page.shared.slot]} — on every page` : null;

/** What publishing a shared part changes: every page that shows it. */
export function sharedChange(part: Shared): string {
  const slot = part.slot;
  if (part.pages === 0) return `Nothing is live yet: every page you publish shows it.`;
  if (part.pages === 1) return `This changes the ${slot} of the 1 page that shows it.`;
  return `This changes the ${slot} of all ${part.pages} pages.`;
}

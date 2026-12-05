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

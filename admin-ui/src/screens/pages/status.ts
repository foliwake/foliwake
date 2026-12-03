import type { ReleasePage } from '../../api/types';

export const STATUS: Record<ReleasePage['state'], { label: string; kind: 'good' | 'warning' | 'neutral' | 'info' }> = {
  changed: { label: 'Changed', kind: 'warning' },
  new: { label: 'New page', kind: 'info' },
  moved: { label: 'Address changed', kind: 'warning' },
  same: { label: 'Unchanged', kind: 'neutral' },
  'live-only': { label: 'Live only (not in preview)', kind: 'neutral' },
};

export const pageName = (page: ReleasePage) => page.title ?? page.path;

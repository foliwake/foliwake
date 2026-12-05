// The Technical details of the page drawer (PageDrawer.tsx): IDs, paths, releases and stored sizes, closed by default.
import type { PageCompare, ReleasePage, ReleaseView, SourceLink } from '../../api/types';
import type { Loaded } from './PageCompare';

import { disclosureClass, monoClass, reviewListClass } from '@/lib/classes';

type View = Extract<ReleaseView, { available: true }>;

export function DrawerTechnical({
  page,
  view,
  compare,
  link,
}: {
  page: ReleasePage;
  view: View;
  compare: Loaded<PageCompare> | null;
  link: Loaded<SourceLink> | null;
}) {
  return (
    <details className={disclosureClass} data-testid="drawer-technical">
      <summary>Technical details</summary>
      <dl className={reviewListClass}>
        <div>
          <dt>Page ID</dt>
          <dd className={monoClass}>{page.pageId}</dd>
        </div>
        <div>
          <dt>Prepared path</dt>
          <dd className={monoClass}>{page.previewPath ?? '—'}</dd>
        </div>
        <div>
          <dt>Live path</dt>
          <dd className={monoClass}>{page.livePath ?? '—'}</dd>
        </div>
        <div>
          <dt>Preview release</dt>
          <dd className={monoClass}>{view.preview?.release ?? '—'}</dd>
        </div>
        <div>
          <dt>Live release</dt>
          <dd className={monoClass}>{view.live?.release ?? '—'}</dd>
        </div>
        {page.source ? (
          <div>
            <dt>Source</dt>
            <dd className={monoClass}>
              {page.source}
              {view.expect?.sources[page.source] ? ` · ${view.expect.sources[page.source]}` : ''}
            </dd>
          </div>
        ) : null}
        {compare?.state === 'done' ? (
          <div>
            <dt>Stored bytes</dt>
            <dd className={monoClass}>
              live {compare.value.live?.bytes ?? '—'} · prepared {compare.value.preview?.bytes ?? '—'}
            </dd>
          </div>
        ) : null}
        {link?.state === 'done' && !link.value.url ? (
          <div>
            <dt>Original source link</dt>
            <dd className={monoClass}>{link.value.reason ?? 'not available'}</dd>
          </div>
        ) : link?.state === 'failed' ? (
          <div>
            <dt>Original source link</dt>
            <dd className={monoClass}>{link.code}</dd>
          </div>
        ) : null}
      </dl>
    </details>
  );
}

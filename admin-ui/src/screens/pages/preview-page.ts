// «Preview this page» (fast preview): the page's snapshot source is synced for this page only (its
// item is read again; every other page is kept when unchanged upstream), then only this page is
// previewed; the rest of the preview stays as it is. A page of a working folder is previewed directly.
import type { AdminApi } from '../../api/client';
import type { ReleasePage, SiteView } from '../../api/types';
import type { SitePath } from '../path/use-site-path';

export function previewPage(api: AdminApi, site: SiteView, ops: SitePath['ops'], page: ReleasePage): void {
  const source = site.sources.find((s) => s.id === page.source && s.mode === 'snapshot' && s.enabled);
  const syncFirst = source ? [source.id] : [];
  void ops.start(() => api.preview(site.id, [page.pageId], syncFirst, undefined, syncFirst.length > 0));
}

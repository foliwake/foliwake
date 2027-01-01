// The page drawer of Pages as the route opens it (usePageRoute.ts), or a note when the route names a page
// the list does not have (#/sites/<id>/pages/<pageId>).
import type { PendingChange, ReleasePage, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import type { SitePath } from '../path/use-site-path';
import type { UnpublishOffer } from './live-changes';
import { textButton } from './links';
import { PageDrawer } from './PageDrawer';
import { previewPage } from './preview-page';
import type { usePageRoute } from './usePageRoute';

import { Alert, AlertDescription } from '@/components/ui/alert';

export function PagesDrawer({
  site,
  path,
  pageId,
  route,
  selected,
  toggle,
  pendingPages,
  label,
  startPreview,
  unpublishFor,
  showNewer,
}: {
  site: SiteView;
  path: SitePath;
  pageId: string | null;
  route: ReturnType<typeof usePageRoute>;
  selected: string[];
  toggle: (pageId: string, on: boolean) => void;
  pendingPages: Map<string, PendingChange>;
  label: { short: string; long: string };
  startPreview: () => void;
  unpublishFor: (page: ReleasePage) => UnpublishOffer | null;
  /** Shows the newest preview, whatever was chosen in this one. */
  showNewer: () => void;
}) {
  const app = useApp();
  const { view, ops, one } = path;
  const { drawerPage, closePage } = route;
  if (pageId && view && !drawerPage) return <PageNotListed onBack={closePage} />;
  if (!drawerPage || !view) return null;
  return (
    <PageDrawer
      key={drawerPage.pageId}
      site={site}
      view={view}
      page={drawerPage}
      selected={selected.includes(drawerPage.pageId)}
      onSelect={(on) => toggle(drawerPage.pageId, on)}
      onClose={closePage}
      onRefresh={showNewer}
      pending={pendingPages.get(drawerPage.pageId) ?? null}
      sourceShort={label.short}
      sourceLong={label.long}
      takeDisabled={one.button.disabled || one.state === 'running'}
      onTake={startPreview}
      onPreviewPage={() => previewPage(app.api, site, ops, drawerPage)}
      unpublish={unpublishFor(drawerPage)}
    />
  );
}

function PageNotListed({ onBack }: { onBack: () => void }) {
  return (
    <Alert variant="warning" className="mt-4" role="status" data-testid="page-not-listed">
      <AlertDescription>
        <p>
          That page is not in the current list.{' '}
          <button type="button" className={textButton} onClick={onBack}>
            Back to all pages
          </button>
        </p>
      </AlertDescription>
    </Alert>
  );
}

// The page drawer follows the route (#/sites/<id>/pages/<pageId>); closing it returns focus to the row.
import type { SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { siteHash } from '../../routes';
import type { SitePath } from '../path/use-site-path';

export function usePageRoute(site: SiteView, view: SitePath['view'], pageId: string | null) {
  const { navigate } = useApp();
  const drawerPage = pageId && view ? (view.pages.find((p) => p.pageId === pageId) ?? null) : null;
  const openPage = (id: string) => navigate(siteHash(site.id, 'pages', id));
  const closePage = () => {
    const id = pageId;
    navigate(siteHash(site.id, 'pages'), { replace: true });
    window.requestAnimationFrame(() => {
      if (id) document.querySelector<HTMLElement>(`[data-open-page="${CSS.escape(id)}"]`)?.focus();
    });
  };
  return { drawerPage, openPage, closePage };
}

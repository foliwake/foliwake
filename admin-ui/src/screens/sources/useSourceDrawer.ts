// The source drawer of Sources follows the route (#/sites/<id>/sources/<sourceId>); a new source opens it
// without a route. Closing it gives the focus back to what opened it.
import { useEffect, useRef, useState, type MouseEvent } from 'react';

import { useApp } from '../../app-context';
import type { SiteView } from '../../api/types';
import { siteHash } from '../../routes';

export type DrawerMode = 'status' | 'settings';

/**
 * A source whose name button should get the focus once it exists. A save reloads the configuration and
 * the screen is mounted again (its key includes the configuration revision) only after the site is read
 * again, so the button may not exist yet when the drawer closes: the new screen applies it on mount.
 */
let pendingFocus: string | null = null;

/** Focus the element that opened a drawer, or the source's name button when it is gone (re-rendered). */
export function focusOpener(opener: HTMLElement | null, sourceId: string | null) {
  pendingFocus = sourceId;
  window.requestAnimationFrame(() => {
    if (opener?.isConnected) {
      opener.focus();
      pendingFocus = null;
      return;
    }
    const button = sourceId
      ? document.querySelector<HTMLElement>(`[data-open-source="${CSS.escape(sourceId)}"]`)
      : null;
    if (button) {
      button.focus();
      pendingFocus = null;
    }
  });
}

/** The open drawer (a source from the route, or a new source) and how it opens and closes. */
export function useSourceDrawer(site: SiteView, focus: string | null) {
  // Focus a source's name that a closed drawer asked for before this screen was mounted again.
  useEffect(() => {
    if (!pendingFocus) return;
    const button = document.querySelector<HTMLElement>(`[data-open-source="${CSS.escape(pendingFocus)}"]`);
    if (button) {
      button.focus();
      pendingFocus = null;
    }
  }, []);
  const { navigate } = useApp();
  const [adding, setAdding] = useState(false);
  // The drawer of a source opens on its status, or straight on Edit settings (⋯, «Add a token»).
  const [mode, setMode] = useState<DrawerMode>('status');
  const opener = useRef<HTMLElement | null>(null);

  // ---- the source drawer follows the route (#/sites/<id>/sources/<sourceId>); an unknown ID returns to the list.
  const drawerSource = focus ? (site.sources.find((s) => s.id === focus) ?? null) : null;
  useEffect(() => {
    if (focus && !site.sources.some((s) => s.id === focus)) navigate(siteHash(site.id, 'sources'), { replace: true });
  }, [focus, navigate, site.id, site.sources]);
  const openSource = (id: string, event?: MouseEvent<HTMLElement>, next: DrawerMode = 'status') => {
    opener.current = event?.currentTarget ?? (document.activeElement as HTMLElement | null);
    setMode(next);
    navigate(siteHash(site.id, 'sources', id), { replace: true });
  };
  const closeSource = () => {
    const id = focus;
    navigate(siteHash(site.id, 'sources'), { replace: true });
    focusOpener(opener.current, id);
    opener.current = null;
  };
  const openNew = (event: MouseEvent<HTMLElement>) => {
    opener.current = event.currentTarget;
    setAdding(true);
  };
  const closeNew = () => {
    setAdding(false);
    focusOpener(opener.current, null);
    opener.current = null;
  };
  const drawerOpen = drawerSource !== null || adding;
  return { adding, opener, drawerSource, openSource, closeSource, openNew, closeNew, drawerOpen, mode, setMode };
}

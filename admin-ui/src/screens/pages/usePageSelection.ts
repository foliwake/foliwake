// The selection of Pages (§1.1, §5): it belongs to the site and to the preview it was made in. Filters never
// hide it; a page that is no longer publishable drops out; a new preview clears it (and an open
// confirmation) and says so. The rules are in selection.ts (tested in test/admin-ui/page-selection.test.js).
import { useEffect, useMemo, useRef, useState } from 'react';

import type { ExpectedVersion, ReleasePage, SiteView } from '../../api/types';
import type { SitePath } from '../path/use-site-path';
import { keepPublishable, previewChanged, toggled } from './selection';

/** What the confirmation shows and the publish request sends. */
export interface PublishRequest {
  pages: ReleasePage[];
  expect: ExpectedVersion;
  useSelected: string[];
  previewAt: string;
  /** Changed pages not selected: they stay unpublished. */
  others: number;
}

export function usePageSelection(site: SiteView, view: SitePath['view']) {
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<PublishRequest | null>(null);
  const [useSelected, setUseSelected] = useState<string[]>([]);
  const [cleared, setCleared] = useState(false);

  // The selection belongs to the site it was made on.
  useEffect(() => setSelected([]), [site.id, site.problem]);
  // The selection follows the preview: pages that are no longer publishable drop out.
  const publishable = useMemo(
    () => new Set((view?.pages ?? []).filter((p) => p.selectable).map((p) => p.pageId)),
    [view],
  );
  useEffect(() => setSelected((list) => keepPublishable(list, publishable)), [publishable]);
  // Ticked pages belong to the preview they were ticked in. A new preview (this tab's or
  // another's) clears them and closes an open confirmation, and says so.
  const previewRelease = view?.preview?.release ?? null;
  const shown = useRef<{ release: string | null; selection: boolean }>({ release: null, selection: false });
  shown.current.selection = selected.length > 0 || confirm !== null;
  useEffect(() => {
    const before = shown.current.release;
    if (previewChanged(before, previewRelease, shown.current.selection)) setCleared(true);
    shown.current.release = previewRelease ?? before;
    setSelected([]);
    setConfirm(null);
  }, [previewRelease]);
  const toggle = (id: string, on: boolean) => {
    setCleared(false);
    setSelected((list) => toggled(list, id, on));
  };
  return {
    selected,
    setSelected,
    confirm,
    setConfirm,
    useSelected,
    setUseSelected,
    cleared,
    setCleared,
    publishable,
    toggle,
  };
}

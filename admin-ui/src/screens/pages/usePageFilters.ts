// The filter and view state of Pages: search, status, source and folder, and List | Tree.
import { useEffect, useState } from 'react';

import type { SiteView } from '../../api/types';
import { readViewChoice, writeViewChoice } from './filters';
import { defaultView } from './tree';

/** `pageCount`: the pages of the preview (Tree is the default above 50). */
export function usePageFilters(site: SiteView, pageCount: number) {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'changed' | 'all'>('changed');
  const [sourceFilter, setSourceFilter] = useState('');
  const [folderFilter, setFolderFilter] = useState('');
  // List | Tree: remembered per site in this browser; default Tree above 50 pages.
  const [chosenView, setChosenView] = useState<'list' | 'tree' | null>(null);
  useEffect(() => setChosenView(readViewChoice(site.id)), [site.id]);
  const viewMode = chosenView ?? defaultView(pageCount);
  const chooseView = (mode: 'list' | 'tree') => {
    setChosenView(mode);
    writeViewChoice(site.id, mode);
  };
  return {
    query,
    setQuery,
    statusFilter,
    setStatusFilter,
    sourceFilter,
    setSourceFilter,
    folderFilter,
    setFolderFilter,
    viewMode,
    chooseView,
  };
}

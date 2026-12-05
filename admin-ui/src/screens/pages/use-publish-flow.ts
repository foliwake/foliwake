// From the strip's «Publish N pages…» to the confirmation: the server resolves the selection against the
// reviewed preview (`channels.changes` with `select`), and the dialog lists exactly those pages. Publishing
// sends that list with the reviewed `expect` (PublishConfirm.tsx), so a preview that moved on refuses it.
import { useCallback } from 'react';

import { ApiError } from '../../api/client';
import type { CoreClient } from '../../api/core';
import type { SiteView } from '../../api/types';
import type { SitePath } from '../path/use-site-path';
import { type PageRules, resolveSelection } from './use-page-rules';

const refusal = (error: unknown) => {
  if (error instanceof ApiError && error.code === 'PREVIEW_CHANGED') {
    return 'The preview changed since you reviewed it: review the pages again.';
  }
  return `The selection could not be checked: ${error instanceof Error ? error.message : 'the request failed'}.`;
};

export function usePublishFlow(core: CoreClient, site: SiteView, path: SitePath, rules: PageRules, blocked: boolean) {
  const { view, loadRelease } = path;
  const staleIds = site.sources.filter((s) => s.mode === 'snapshot' && s.stale).map((s) => s.id);
  const differing = view?.pages.filter((p) => p.selectable).length ?? 0;

  return useCallback(() => {
    // A second click while the server resolves the selection does nothing (the button keeps its focus).
    if (blocked || rules.resolving || !view?.expect || !view.preview) return;
    const { expect, preview } = view;
    rules.setResolving(true);
    rules.setResolveError(null);
    resolveSelection(core, site, view, rules).then(
      (pages) => {
        rules.setResolving(false);
        if (!pages?.length) return rules.setResolveError('Nothing is selected: tick the pages to publish.');
        const useSelected = rules.useSelected.filter((id) => staleIds.includes(id));
        rules.setConfirm({ pages, expect, useSelected, previewAt: preview.at, others: differing - pages.length });
      },
      (error: unknown) => {
        rules.setResolving(false);
        rules.setResolveError(refusal(error));
        if (error instanceof ApiError && error.code === 'PREVIEW_CHANGED') void loadRelease();
      },
    );
  }, [blocked, view, core, site, rules, staleIds, differing, loadRelease]);
}

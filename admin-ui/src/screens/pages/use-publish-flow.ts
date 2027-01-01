// From the strip's «Publish N pages…» to the confirmation: the server resolves the selection against the
// reviewed preview (`channels.changes` with `select`), and the dialog lists exactly those pages. Publishing
// sends that list with the reviewed `expect` (PublishConfirm.tsx), so a preview that moved on refuses it. An answer
// that comes after the selection or the preview changed is dropped (use-page-rules.ts).
import { useCallback } from 'react';

import { ApiError } from '../../api/client';
import type { CoreClient } from '../../api/core';
import type { SiteView } from '../../api/types';
import type { SitePath } from '../path/use-site-path';
import { type PageRules, resolveSelection } from './use-page-rules';

/** Null: a newer preview is there, and the screen offers it (newer-preview.tsx). */
const refusal = (error: unknown) => {
  if (error instanceof ApiError && error.code === 'PREVIEW_CHANGED') return null;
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
    const useSelected = rules.useSelected.filter((id) => staleIds.includes(id));
    const decision = rules.begin();
    resolveSelection(core, site, view, rules).then(
      (pages) =>
        rules.end(decision, () => {
          if (!pages?.length) return rules.fail('Nothing is selected: tick the pages to publish.');
          const others = differing - pages.length;
          rules.setConfirm({ decision, pages, expect, useSelected, previewAt: preview.at, others });
        }),
      (error: unknown) =>
        rules.end(decision, () => {
          rules.fail(refusal(error));
          if (error instanceof ApiError && error.code === 'PREVIEW_CHANGED') void loadRelease();
        }),
    );
  }, [blocked, view, core, site, rules, staleIds, differing, loadRelease]);
}

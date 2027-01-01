// One rule for a later preview while Pages is open. As long as the person has chosen nothing, the screen shows it by
// itself, with every page ticked as on a first visit. Once they have (a tick, a search or a source that narrows the
// rows, an open page or question, a publication of theirs that runs or was refused), the screen stays on the preview they look at, and one quiet line offers the later
// one. Showing it starts a fresh choice. So nothing goes live that was not on the screen.
import { useEffect } from 'react';

import type { SitePath } from '../path/use-site-path';
import type { PageRules } from './use-page-rules';
import type { PagesQuery } from './use-pages-data';
import type { usePublishFollow } from './usePublishFollow';

import { textButtonClass } from '@/lib/classes';

interface Chosen {
  path: SitePath;
  rules: PageRules;
  query: PagesQuery;
  follow: ReturnType<typeof usePublishFollow>;
  /** A page is open, pages are picked for the storage graph, or a question about live is open. */
  isBusy: boolean;
}

/** Whether something was chosen about the preview on the screen, and how to show the newest one. */
export function useNewerPreview({ path, rules, query, follow, isBusy }: Chosen) {
  const { isNewer, loadRelease } = path;
  const { followedPublish } = follow;
  const isPublishing = followedPublish?.state === 'running';
  const isRefused = followedPublish?.code === 'PUBLISH_PREVIEW_CHANGED';
  const isNarrowed = query.query.trim() !== '' || query.source !== '';
  const isChosen = rules.isChosen || isNarrowed || isBusy || isPublishing || isRefused;
  useEffect(() => {
    if (isNewer && !isChosen) void loadRelease(true);
  }, [isNewer, isChosen, loadRelease]);
  const showNewest = () => {
    rules.startAnew();
    if (isRefused) follow.dismissPublish();
    void loadRelease(true);
  };
  return { isChosen, showNewest };
}

export function NewerPreview({ onShow }: { onShow: () => void }) {
  return (
    <p role="status" className="text-muted-foreground mb-4 text-sm" data-testid="newer-preview">
      A newer preview is ready.{' '}
      <button type="button" className={textButtonClass} onClick={onShow}>
        Show it
      </button>
    </p>
  );
}

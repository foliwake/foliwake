// The publication Pages follows (W3): the one started here, or after a reload the one still running.
import { useEffect, useRef, useState } from 'react';

import type { Job, ReleasePage } from '../../api/types';
import { settleDelivery } from '../../publication-state';
import type { SitePath } from '../path/use-site-path';

export function usePublishFollow({
  ops,
  view,
  releaseReadAt,
  loadRelease,
}: Pick<SitePath, 'ops' | 'view' | 'releaseReadAt' | 'loadRelease'>) {
  const [followed, setFollowed] = useState<{ publish: { id: string; pages: ReleasePage[] } | null }>({ publish: null });
  // A publication that ended with its refresh unconfirmed is shown complete once the durable state says so (never the
  // reverse).
  const settle = (job: Job): Job => settleDelivery(job, view?.live, releaseReadAt);
  const followedJob = followed.publish ? (ops.jobs.find((j) => j.id === followed.publish?.id) ?? null) : null;
  const followedPublish = followedJob ? settle(followedJob) : null;
  // W3: after a reload or a reopened browser, follow a publication again while its job runs — including
  // while its cache refresh is pending (the job lives in the admin process, not in this tab). Not after
  // Dismiss. A refresh still pending after the job ended (or after an admin restart) is shown from the
  // durable state (LiveDeliveryNote). Only when this tab follows none: the oldest such job is the one
  // executing (later ones wait behind it).
  const dismissed = useRef(new Set<string>());
  const unfinishedPublish =
    ops.jobs.filter((j) => j.kind === 'publish' && j.state === 'running' && !dismissed.current.has(j.id)).at(-1) ??
    null;
  useEffect(() => {
    if (followed.publish || !unfinishedPublish) return;
    const ids = unfinishedPublish.pages ?? [];
    setFollowed((f) =>
      f.publish
        ? f
        : {
            ...f,
            publish: {
              id: unfinishedPublish.id,
              pages: ids.map((id) => view?.pages.find((p) => p.pageId === id) ?? ({ pageId: id } as ReleasePage)),
            },
          },
    );
  }, [unfinishedPublish, followed.publish, view]);
  // W3: live changed at the commit: read the release state again then, not only when the job ends.
  const committedAt = followedPublish?.delivery?.committedAt ?? null;
  useEffect(() => {
    if (committedAt) void loadRelease();
  }, [committedAt, loadRelease]);
  const dismissPublish = () =>
    setFollowed((f) => {
      if (f.publish) dismissed.current.add(f.publish.id);
      return { ...f, publish: null };
    });
  return { followed, setFollowed, settle, followedPublish, dismissPublish };
}

// Said before the first video of a site is uploaded: it cannot be taken back (website/guide/media.md "Before you begin").
import { useEffect, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { UploadRow } from './upload-rows';

import { Note } from '@/components/note';

const ONE_VIDEO = { kind: 'video', limit: 1 } as const;

/** Whether the catalog has a video, also in the trash; an answer nobody gives counts as none. */
async function hasVideo(core: CoreClient, site: string): Promise<boolean> {
  const lists = [core.mediaList(site, ONE_VIDEO), core.mediaList(site, { ...ONE_VIDEO, trashed: true })];
  const totals = await Promise.all(lists.map((list) => list.then(({ total }) => total).catch(() => 0)));
  return totals.some((total) => total > 0);
}

const isVideo = ({ form, unusable, state }: UploadRow): boolean =>
  form?.ext === 'mp4' && unusable === null && state.kind !== 'saved';

interface FirstVideoProps {
  core: CoreClient;
  site: string;
  rows: readonly UploadRow[];
}

export function FirstVideo({ core, site, rows }: FirstVideoProps) {
  const isAsked = rows.some(isVideo);
  const [isFirst, setIsFirst] = useState(false);
  useEffect(() => {
    if (!isAsked) return setIsFirst(false);
    let isCurrent = true;
    void hasVideo(core, site).then((has) => isCurrent && setIsFirst(!has));
    return () => void (isCurrent = false);
  }, [isAsked, core, site]);
  return (
    <div role="status" className="empty:hidden" data-testid="first-video">
      {isFirst ? (
        <Note title="The first video in Media cannot be undone." warning>
          From then on an older Foliwake engine cannot read the catalog of the site, also when the video is in the trash
          or videos are no longer allowed.
        </Note>
      ) : null}
    </div>
  );
}

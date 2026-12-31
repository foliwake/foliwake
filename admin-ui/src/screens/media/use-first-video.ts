// Whether an upload brings the first video of a site, which cannot be taken back (website/guide/media.md "Before you
// begin"). Nothing is sent before that is known, or known not to be found out.
import { useEffect, useState } from 'react';

import type { CoreClient } from '../../api/core';
import { type UploadRow, isAddedAsVideo } from './upload-rows';

/** `asking`: not known yet. `unknown`: the server did not say. */
export type FirstVideo = 'none' | 'asking' | 'first' | 'unknown';

const ONE_VIDEO = { kind: 'video', limit: 1 } as const;
/** How long the server has to say it. */
const ANSWER_MS = 10_000;

/** Whether the catalog has a video, also in the trash. */
async function hasVideo(core: CoreClient, site: string): Promise<boolean> {
  const lists = [core.mediaList(site, ONE_VIDEO), core.mediaList(site, { ...ONE_VIDEO, trashed: true })];
  return (await Promise.all(lists)).some(({ total }) => total > 0);
}

const isNewVideo = (row: UploadRow): boolean =>
  isAddedAsVideo(row) && row.unusable === null && row.state.kind !== 'saved';

export function useFirstVideo(core: CoreClient, site: string, rows: readonly UploadRow[]): FirstVideo {
  const isAsked = rows.some(isNewVideo);
  const [answer, setAnswer] = useState<FirstVideo>('asking');
  useEffect(() => {
    if (!isAsked) return;
    setAnswer('asking');
    let isOpen = true;
    const say = (said: FirstVideo) => {
      if (isOpen) setAnswer(said);
      isOpen = false;
    };
    const late = window.setTimeout(() => say('unknown'), ANSWER_MS);
    hasVideo(core, site).then(
      (has) => say(has ? 'none' : 'first'),
      () => say('unknown'),
    );
    return () => {
      isOpen = false;
      window.clearTimeout(late);
    };
  }, [isAsked, core, site]);
  return isAsked ? answer : 'none';
}

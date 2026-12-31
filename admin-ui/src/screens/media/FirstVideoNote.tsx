// Said before the first video of a site is uploaded (use-first-video.ts).
import type { FirstVideo } from './use-first-video';

import { Note } from '@/components/note';

export function FirstVideoNote({ video }: { video: FirstVideo }) {
  return (
    <div role="status" className="empty:hidden" data-testid="first-video">
      {video === 'asking' ? <p>Looking whether the site has a video already…</p> : null}
      {video === 'first' || video === 'unknown' ? (
        <Note title="The first video in Media cannot be undone." warning>
          From then on an older Foliwake engine cannot read the catalog of the site, also when the video is in the trash
          or videos are no longer allowed.
          {video === 'unknown' ? ' The server did not say whether this site has a video already.' : null}
        </Note>
      ) : null}
    </div>
  );
}

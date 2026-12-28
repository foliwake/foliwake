// A video to watch, in the browser's own player. Nothing of it is fetched before a person starts it, so its size is not
// known until then: it has a frame of one shape from the start, and stands in it whole, whatever shape it has itself.
import { useRef } from 'react';

import { Unplayed } from './Unplayed';
import { playAlone, usePlayer } from './use-playing';
import type { FileViewer, ViewerProps } from './viewer';

import { cn } from '@/lib/utils';

const FRAME = cn(
  'aspect-video w-full rounded-lg bg-black object-contain',
  'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px]',
);

interface PlayerProps extends ViewerProps {
  className?: string;
}

function Player({ title, version, source, className }: PlayerProps) {
  const ref = useRef<HTMLVideoElement>(null);
  const { reason, ask, again } = usePlayer(source, ref);
  return (
    <div className="grid gap-1.5">
      <video
        ref={ref}
        controls
        // Its own download would come without the CSRF header and be refused; the versions have a button for it.
        controlsList="nodownload"
        playsInline
        preload="none"
        aria-label={`Play ${title}, version ${version.n}`}
        className={cn(FRAME, className)}
        onPlay={(event) => playAlone(event.currentTarget)}
        onError={ask}
      />
      <Unplayed n={version.n} reason={reason} again={again} />
    </div>
  );
}

/** Smaller in the list, where several stand below each other. */
function VersionPlayer(props: ViewerProps) {
  return <Player {...props} className="max-w-xs rounded-md" />;
}

export const video: FileViewer = { Details: Player, Version: VersionPlayer, versionPlace: 'below', note: null };

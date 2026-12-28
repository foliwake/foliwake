// A recording to listen to, in the browser's own player. Nothing of it is fetched before a person starts it, and then
// only the parts that are played.
import { useRef } from 'react';

import { playAlone, usePlayFailure } from './use-playing';
import type { FileViewer, ViewerProps } from './viewer';

import { Button } from '@/components/ui/button';

function Player({ title, version, source }: ViewerProps) {
  const ref = useRef<HTMLAudioElement>(null);
  const { reason, ask, again } = usePlayFailure(source, ref);
  return (
    <div className="grid gap-1.5">
      <audio
        ref={ref}
        controls
        // Its own download would come without the CSRF header and be refused; the versions have a button for it.
        controlsList="nodownload"
        preload="none"
        src={source.address}
        aria-label={`Play ${title}, version ${version.n}`}
        className="focus-visible:ring-ring/50 h-11 w-full rounded-md outline-none focus-visible:ring-[3px]"
        onPlay={(event) => playAlone(event.currentTarget)}
        onError={ask}
      />
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm empty:hidden">
        {reason === null ? null : (
          <>
            <span className="text-destructive">
              Version {version.n} does not play. {reason}
            </span>
            <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" onClick={again}>
              Try again
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

export const recording: FileViewer = { Details: Player, Version: Player, versionPlace: 'below', note: null };

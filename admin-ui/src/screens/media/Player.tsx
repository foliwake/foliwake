// A recording to listen to, in the browser's own player. Nothing of it is fetched before a person starts it, and then
// only the parts that are played.
import { useRef } from 'react';

import { type PictureOf, originalAddress } from '../../api/media-files';
import { playAlone, usePlayFailure } from './use-playing';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface PlayerProps {
  of: PictureOf;
  /** The title of the item, for the name of the player. */
  title: string;
  className?: string;
}

export function Player({ of, title, className }: PlayerProps) {
  const ref = useRef<HTMLAudioElement>(null);
  const { reason, ask, again } = usePlayFailure(of, ref);
  return (
    <div className={cn('grid gap-1.5', className)}>
      <audio
        ref={ref}
        controls
        // Its own download would come without the CSRF header and be refused; the versions have a button for it.
        controlsList="nodownload"
        preload="none"
        src={originalAddress(of)}
        aria-label={`Play ${title}, version ${of.version}`}
        className="focus-visible:ring-ring/50 h-11 w-full rounded-md outline-none focus-visible:ring-[3px]"
        onPlay={(event) => playAlone(event.currentTarget)}
        onError={ask}
      />
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm empty:hidden">
        {reason === null ? null : (
          <>
            <span className="text-destructive">
              Version {of.version} does not play. {reason}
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

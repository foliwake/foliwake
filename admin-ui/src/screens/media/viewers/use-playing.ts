// What players share, whatever they play: one plays at a time, and one that cannot says why in words.
import { type RefObject, useEffect, useState } from 'react';

import type { FileSource } from './viewer';

/** The one that plays, or played last. */
let started: HTMLMediaElement | null = null;

/** For the `play` event: the one that played before is paused where it is. */
export function playAlone(media: HTMLMediaElement): void {
  if (started !== media) started?.pause();
  started = media;
}

function forget(media: HTMLMediaElement | null): void {
  if (started === media) started = null;
}

const UNPLAYABLE = 'The browser cannot play this file. Download it to open it in another program.';

/**
 * The failure of a player, in words, and another try. The element tells no reason, so the server is asked for one; when
 * it has none, the bytes are not what the browser plays.
 */
export function usePlayFailure(source: FileSource, ref: RefObject<HTMLMediaElement | null>) {
  const [reason, setReason] = useState<string | null>(null);
  useEffect(() => {
    const media = ref.current;
    return () => forget(media);
  }, [ref]);
  const ask = () => void source.whyUnread().then((why) => setReason(why ?? UNPLAYABLE));
  const again = () => {
    const media = ref.current;
    if (media === null) return;
    setReason(null);
    media.load();
    // One that fails again says so by its error event.
    media.play().catch(() => {});
    media.focus();
  };
  return { reason, ask, again };
}

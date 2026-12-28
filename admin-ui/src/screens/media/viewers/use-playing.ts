// What players share, whatever they play: one plays at a time, one that cannot play says why in words, and one that
// goes away gives back what the browser holds for it.
import { type RefObject, useEffect, useRef, useState } from 'react';

import type { FileSource } from './viewer';

/** The one that plays, or played last. */
let started: HTMLMediaElement | null = null;

/** For the `play` event: the one that played before is paused where it is. */
export function playAlone(media: HTMLMediaElement): void {
  if (started !== media) started?.pause();
  started = media;
}

/** Ends what the browser still reads: an element out of the page may go on with it, and the server with its answer. */
function release(media: HTMLMediaElement): void {
  if (started === media) started = null;
  media.pause();
  media.removeAttribute('src');
  media.load();
}

const NO_REASON = 'The browser could not play it, and the server gives no reason.';

/**
 * Gives the element of `ref` the file of `source`, and takes it away with the player. `ask` is for its error event: the
 * element tells no reason, so the server is asked for one. `again` is another try, from the same place.
 */
export function usePlayer(source: FileSource, ref: RefObject<HTMLMediaElement | null>) {
  const [reason, setReason] = useState<string | null>(null);
  const asking = useRef<AbortController | null>(null);
  useEffect(() => {
    const media = ref.current;
    if (media === null) return;
    media.src = source.address;
    return () => {
      asking.current?.abort();
      release(media);
    };
  }, [source, ref]);
  const ask = () => {
    asking.current?.abort();
    const { signal } = (asking.current = new AbortController());
    void source.whyUnplayed(signal).then((why) => signal.aborted || setReason(why ?? NO_REASON));
  };
  const again = () => {
    const media = ref.current;
    if (media === null) return;
    const place = media.currentTime;
    setReason(null);
    media.load();
    if (place > 0) media.currentTime = place;
    // One that fails again says so by its error event.
    media.play().catch(() => {});
    media.focus();
  };
  return { reason, ask, again };
}

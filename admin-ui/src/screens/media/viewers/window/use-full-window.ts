// A <dialog> that lies in the page as any other box, and grows over the whole window as a modal one. It is one element
// all the time and stays where it is in the document: a frame in it is not loaded again, and a drawing on a canvas is
// not made anew. The browser itself makes everything else inert, puts it over all, and closes it on Escape.
import { type RefObject, useCallback, useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';

import { KeptPlace } from './keep-place';

type Dialog = RefObject<HTMLDialogElement | null>;

/** `toggle` is the button for both ways: it has the focus after each, or what is left when it went away. */
export function useFullWindow(dialog: Dialog, toggle: RefObject<HTMLElement | null>) {
  const [isFull, setIsFull] = useState(false);
  /** What it leaves empty in the page, so nothing else there moves. */
  const [room, setRoom] = useState<number>();
  const [place] = useState(() => new KeptPlace());
  useLayoutEffect(() => place.afterChange(), [place, isFull]);

  const resize = useCallback(
    (toFull: boolean) => {
      const element = dialog.current;
      if (element === null) return;
      place.beforeChange(element);
      const { offsetHeight } = element;
      flushSync(() => {
        setRoom(toFull ? offsetHeight : undefined);
        setIsFull(toFull);
      });
    },
    [dialog, place],
  );
  const grow = () => {
    resize(true);
    dialog.current?.showModal();
    toggle.current?.focus({ preventScroll: true });
  };
  const shrink = () => dialog.current?.close();
  /** For its close event, which also Escape leads to. */
  const onClosed = () => {
    resize(false);
    // What broke while it was large has no button to grow again, but one for another try.
    const next = toggle.current ?? dialog.current?.querySelector('button') ?? dialog.current;
    next?.focus({ preventScroll: true });
  };
  return { isFull, room, grow, shrink, onClosed };
}

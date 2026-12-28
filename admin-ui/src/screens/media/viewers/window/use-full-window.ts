// A <dialog> that lies in the page as any other box, and grows over the whole window as a modal one. It is one element
// all the time and stays where it is in the document: a frame in it is not loaded again, and a drawing on a canvas is
// not made anew. The browser itself makes everything else inert, puts it over all, and closes it on Escape.
import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { keepPlace } from './keep-place';

type Dialog = RefObject<HTMLDialogElement | null>;

/** `toggle` is the button for both ways: it has the focus after each. */
export function useFullWindow(dialog: Dialog, toggle: RefObject<HTMLElement | null>) {
  const [isFull, setIsFull] = useState(false);
  /** What it leaves empty in the page, so nothing else there moves. */
  const [room, setRoom] = useState<number>();
  const returnToPlace = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    returnToPlace.current?.();
    returnToPlace.current = null;
  }, [isFull]);

  const resize = useCallback(
    (toFull: boolean) => {
      const element = dialog.current;
      if (element === null) return;
      returnToPlace.current = keepPlace(element);
      const { offsetHeight } = element;
      flushSync(() => {
        setRoom(toFull ? offsetHeight : undefined);
        setIsFull(toFull);
      });
    },
    [dialog],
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
    toggle.current?.focus({ preventScroll: true });
  };
  return { isFull, room, grow, shrink, onClosed };
}

// The keyboard after a recovery: its button goes away with the result, and sometimes the whole block with it.
// The focus then goes to the result, or to the block that took its place, never back to the top of the page.
import { type RefObject, useEffect, useRef } from 'react';

import type { RecoveryState } from './run';

/** Where the block stands, to find what stands there after it. */
interface Place {
  block: Element;
  parent: Element | null;
  index: number;
}

const nowhere = (): boolean => document.activeElement === null || document.activeElement === document.body;

function focusOn(element: Element | null | undefined): void {
  if (!(element instanceof HTMLElement)) return;
  element.tabIndex = -1;
  element.focus();
}

function placeOf(box: HTMLElement): Place | null {
  const block = box.parentElement?.closest('[role="status"], [role="alert"], li');
  if (!block) return null;
  const parent = block.parentElement;
  return { block, parent, index: parent ? [...parent.children].indexOf(block) : -1 };
}

const standsThere = ({ block, parent, index }: Place): Element | null | undefined =>
  block.isConnected ? block : parent?.children[index];

/** `asked`: the recovery was asked for in this place. */
export function useFocusKept(
  box: RefObject<HTMLElement | null>,
  step: RecoveryState['step'],
  asked: RefObject<boolean>,
): void {
  const place = useRef<Place | null>(null);
  useEffect(() => {
    if (!box.current) return;
    place.current = placeOf(box.current);
    if (step === 'ended' && asked.current && nowhere()) focusOn(box.current.querySelector('[data-focus]'));
  }, [box, step, asked]);
  useEffect(
    () => () => {
      window.setTimeout(() => {
        if (asked.current && place.current && nowhere()) focusOn(standsThere(place.current));
      });
    },
    [asked],
  );
}

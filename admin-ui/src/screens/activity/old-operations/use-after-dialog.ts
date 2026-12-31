// The keyboard after a decision: the button that opened the dialog goes away with the new state. The focus then goes
// to the line that says what holds, never back to the top of the page.
import { type RefObject, useEffect, useRef } from 'react';

import type { OperationDetailsView } from '../../../api/operation-details';

const isEmpty = (element: Element): boolean => element.textContent === '';

/** Nothing has the focus, or a line that has nothing to say any more. */
function isFocusLost(lines: readonly Element[]): boolean {
  const { activeElement } = document;
  if (activeElement === null || activeElement === document.body) return true;
  return lines.includes(activeElement) && isEmpty(activeElement);
}

export interface AfterDialog {
  isOpen: boolean;
  view: OperationDetailsView | null;
  /** While it does, the lines still change. */
  isBusy: boolean;
  /** Where the focus may go: the first that says something. */
  lines: ReadonlyArray<RefObject<HTMLElement | null>>;
}

export function useFocusAfterDialog({ isOpen, view, isBusy, lines }: AfterDialog): void {
  /** What was on the screen when the dialog was closed; undefined: no dialog was open. */
  const closedWith = useRef<OperationDetailsView | null | undefined>(undefined);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !isOpen) closedWith.current = view;
    wasOpen.current = isOpen;
    if (isOpen || closedWith.current === undefined) return;
    const places = lines.flatMap(({ current }) => (current === null ? [] : [current]));
    if (isFocusLost(places)) places.find((place) => !isEmpty(place))?.focus({ preventScroll: true });
    const isSettled = view !== closedWith.current && !isBusy;
    if (isSettled) closedWith.current = undefined;
    // The lines are the same elements at every render.
  }, [isOpen, view, isBusy]);
}

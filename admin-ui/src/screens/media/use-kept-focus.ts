// Buttons of the upload dialog go away when they are pressed (Upload becomes Stop, a file is left out). The focus would
// fall out of the dialog with them: it goes to the row it was in, to the list, or to the buttons at the foot.
import { type RefObject, useEffect, useRef } from 'react';

const ROW = '[data-row]';
const LIST = '[data-rows]';

/** Where the focus goes when what had it is gone; `place`: the parts of the dialog it was in, the nearest first. */
function nextFocus(dialog: HTMLElement, place: readonly string[]): HTMLElement | null {
  for (const selector of place) {
    const found = dialog.querySelector<HTMLElement>(selector);
    if (found) return found;
  }
  return dialog.querySelector<HTMLElement>('[data-foot] button:not(:disabled)');
}

function placeOf(element: Element): string[] {
  const row = element.closest<HTMLElement>(ROW)?.dataset.row;
  if (row !== undefined) return [`[data-row="${row}"]`, LIST];
  return element.closest('[data-foot]') ? [] : [LIST];
}

/** `inside`: an element of the dialog. */
export function useKeptFocus(inside: RefObject<HTMLElement | null>): void {
  const place = useRef<string[] | null>(null);
  useEffect(() => {
    const dialog = inside.current?.closest('dialog');
    if (!dialog) return;
    const note = ({ target }: FocusEvent) => {
      place.current = target instanceof Element && target !== dialog ? placeOf(target) : null;
    };
    dialog.addEventListener('focusin', note);
    return () => dialog.removeEventListener('focusin', note);
  }, [inside]);
  // After every change of the dialog: a button that is gone or cannot be pressed any more has no focus.
  useEffect(() => {
    const dialog = inside.current?.closest('dialog');
    const isLost = document.activeElement === document.body || document.activeElement === dialog;
    if (!dialog || !isLost || place.current === null) return;
    nextFocus(dialog, place.current)?.focus({ preventScroll: false });
  });
}

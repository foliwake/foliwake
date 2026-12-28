// The focus trap of the modal dialogs and drawers.
import type { KeyboardEvent } from 'react';

const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, iframe, [tabindex]:not([tabindex="-1"])';

/**
 * Whether an element can take keyboard focus now. A closed `<details>` hides its content with
 * `content-visibility` in current browsers, so `offsetParent` is not enough: `checkVisibility()`
 * also excludes that content (the summary itself stays tabbable).
 */
function tabbable(el: HTMLElement): boolean {
  if (el.tabIndex < 0 && el.tagName !== 'SUMMARY') return false;
  if (typeof el.checkVisibility === 'function') return el.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true } as CheckVisibilityOptions);
  return el.offsetParent !== null;
}

/**
 * The shared focus trap of the modal dialogs and drawers: Tab and Shift+Tab wrap between the first
 * and last tabbable element (a details summary and a frame included); focus that left the container is brought back.
 */
export function trapTab(event: KeyboardEvent<HTMLElement>, container: HTMLElement | null) {
  if (event.key !== 'Tab' || !container) return;
  const active = document.activeElement;
  const focusable = [...container.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => el === active || tabbable(el));
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) return;
  if (event.shiftKey && (active === first || !container.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !container.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

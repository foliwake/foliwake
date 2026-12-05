// The open state of a topbar popover (site switcher, account menu): a disclosure, not an ARIA menu, so
// its links and buttons keep their place in the tab order. Opening focuses the current item (or the first);
// a click outside closes it; Escape closes it and returns focus to its button.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled])';

function focusInside(panel: HTMLElement | null) {
  const current = panel?.querySelector<HTMLElement>('[aria-current], input:checked');
  (current ?? panel?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
}

export function usePopover() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) button.current?.focus();
  }, []);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('mousedown', outside);
    focusInside(panel.current);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !open) return;
    event.stopPropagation();
    close(true);
  };
  const toggle = () => setOpen((value) => !value);
  return { open, toggle, close, button, panel, onKeyDown };
}

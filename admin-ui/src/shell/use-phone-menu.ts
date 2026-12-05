// The rail as a menu sheet at phone width: the topbar's button opens it and focus moves to the current
// destination; Escape, the scrim, a chosen link or a wider window close it, and focus returns to the button.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';

import { trapTab } from '@/lib/focus-trap';

const PHONE = '(max-width: 767px)';

function focusCurrent(rail: HTMLElement | null) {
  const current = rail?.querySelector<HTMLElement>('a[aria-current="page"]');
  (current ?? rail?.querySelector<HTMLElement>('a[href], summary'))?.focus();
}

export function usePhoneMenu() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const rail = useRef<HTMLElement>(null);
  // The button is inert while the sheet is open: focus returns to it once the sheet has closed.
  const restoreFocus = useRef(false);
  const close = useCallback(() => {
    restoreFocus.current = true;
    setOpen(false);
  }, []);
  useEffect(() => {
    if (!open && restoreFocus.current) button.current?.focus();
    restoreFocus.current = false;
    if (!open) return;
    focusCurrent(rail.current);
    const query = window.matchMedia(PHONE);
    const onWide = () => (query.matches ? undefined : setOpen(false));
    const onHash = () => setOpen(false);
    query.addEventListener('change', onWide);
    window.addEventListener('hashchange', onHash);
    return () => {
      query.removeEventListener('change', onWide);
      window.removeEventListener('hashchange', onHash);
    };
  }, [open]);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!open) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    } else trapTab(event, rail.current);
  };
  const onRailClick = (event: MouseEvent<HTMLElement>) => {
    if (open && (event.target as HTMLElement).closest('a[href]')) setOpen(false);
  };
  const toggle = () => setOpen((value) => !value);
  return { open, toggle, close, button, rail, onKeyDown, onRailClick };
}

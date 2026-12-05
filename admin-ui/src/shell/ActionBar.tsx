// The phone's sticky action bar: one slot at the bottom of the screen that a screen fills with its main
// action (<PhoneActionBar>). It shows only at phone width (767 px and below) and only while filled; the
// content column then keeps room for it below the last line.
import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { cn } from '@/lib/utils';

const SlotContext = createContext<HTMLElement | null>(null);

/** Hands the slot element to the screens below it. */
export function ActionBarProvider({ slot, children }: { slot: HTMLElement | null; children: ReactNode }) {
  return <SlotContext.Provider value={slot}>{children}</SlotContext.Provider>;
}

export function ActionBarSlot({ slotRef }: { slotRef: (element: HTMLDivElement | null) => void }) {
  return (
    <div
      ref={slotRef}
      data-testid="action-bar"
      className={cn(
        'bg-card fixed inset-x-0 bottom-0 z-25 hidden items-center gap-3 border-t px-4 pt-3',
        'pb-[calc(0.75rem+env(safe-area-inset-bottom))] max-md:flex max-md:empty:hidden',
      )}
    />
  );
}

/** Puts a screen's main action into the phone's action bar (nothing above phone width). */
export function PhoneActionBar({ children }: { children: ReactNode }) {
  const slot = useContext(SlotContext);
  return slot ? createPortal(children, slot) : null;
}

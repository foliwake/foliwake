// The ⋯ of one source row: its actions (Update, Edit settings, Pause…) in a small popover, so the list keeps
// no filled button. A disclosure of buttons, as the topbar popovers: Escape and a click outside close it
// and give the focus back to ⋯.
import { MoreHorizontal } from 'lucide-react';
import { type RefObject, useEffect, useId, useRef, useState } from 'react';

import { cn } from '@/lib/utils';

export interface MenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** Drawn after a rule (Pause…). */
  apart?: boolean;
}

const itemClass = cn(
  'hover:bg-accent flex min-h-10 w-full cursor-pointer items-center rounded px-2.5 text-left font-medium',
  'disabled:cursor-not-allowed disabled:opacity-50',
);

function useCloseOutside(open: boolean, close: () => void, box: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open, close, box]);
}

export function SourceMenu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = () => setOpen(false);
  useCloseOutside(open, close, box);
  const choose = (item: MenuItem) => {
    setOpen(false);
    // ⋯ keeps the focus: a drawer opened from the menu gives it back there when it closes.
    button.current?.focus();
    item.onSelect();
  };
  return (
    <div
      className="relative"
      ref={box}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
    >
      <button
        ref={button}
        type="button"
        className={cn(
          'text-muted-foreground hover:text-foreground grid size-11 cursor-pointer place-items-center rounded-md',
          'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px]',
        )}
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        data-testid="source-menu-button"
        onClick={() => setOpen(!open)}
      >
        <MoreHorizontal className="size-5" aria-hidden="true" />
      </button>
      <ul
        id={id}
        hidden={!open}
        className={cn(
          'bg-popover absolute top-[calc(100%+4px)] right-0 z-30 grid min-w-48',
          'rounded-lg border p-1.5 shadow-lg',
        )}
        data-testid="source-menu"
      >
        {items.map((item) => (
          <li key={item.label} className={cn(item.apart && 'mt-1 border-t pt-1')}>
            <button type="button" className={itemClass} disabled={item.disabled} onClick={() => choose(item)}>
              {item.label}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

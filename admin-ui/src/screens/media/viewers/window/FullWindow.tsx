// The frame around whatever a viewer shows: a line about it with its buttons, and one of them gives it the whole
// window. Every viewer that has no large view of its own uses this one. What is inside learns of the size by CSS alone:
// it is in the group `window`, which has `data-full` then.
import { Maximize2, Minimize2, X } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, type RefObject, type SyntheticEvent, useRef } from 'react';

import { useFullWindow } from './use-full-window';

import { Button } from '@/components/ui/button';
import { trapTab } from '@/lib/focus-trap';
import { cn } from '@/lib/utils';

/** In the page it has nothing of a dialog: no place, size, edge or colour of its own. */
const IN_PAGE = 'static m-0 grid h-auto w-full max-w-none min-w-0 gap-1.5 overflow-visible bg-transparent p-0';
const OVER_ALL = 'fixed inset-0 z-50 m-0 flex h-dvh max-h-none w-full max-w-none flex-col bg-background p-0';

const BAR = cn(
  'flex min-h-8 items-center gap-1',
  'group-data-full/window:bg-card group-data-full/window:border-b group-data-full/window:px-4',
  'group-data-full/window:py-2 max-sm:group-data-full/window:px-3',
);

const BODY = cn(
  'grid min-w-0 gap-1.5',
  'group-data-full/window:flex group-data-full/window:min-h-0 group-data-full/window:flex-1',
  'group-data-full/window:flex-col group-data-full/window:overflow-y-auto group-data-full/window:p-4',
  'max-sm:group-data-full/window:p-2 group-data-full/window:pb-[max(0.5rem,env(safe-area-inset-bottom))]',
);

/** For what is looked at: over the whole window it takes all the height there is. */
export const FILLS = 'group-data-full/window:h-auto group-data-full/window:min-h-40 group-data-full/window:flex-1';

interface FullWindowProps {
  /** Gets the focus when what it shows was opened. */
  ref: RefObject<HTMLDialogElement | null>;
  title: string;
  n: number;
  /** "the drawing", after "Close". */
  noun: string;
  /** Said above it, such as how much of the file it is. */
  about?: ReactNode;
  /** There is something to be seen larger. */
  isShown: boolean;
  isBusy?: boolean;
  closeLabel?: string;
  /** Null for what goes away with the details only. */
  onClose: (() => void) | null;
  children: ReactNode;
}

/** An event of this dialog is none of the drawer it stands in, which React would tell of it too. */
const keepHere = (event: SyntheticEvent) => event.stopPropagation();

export function FullWindow(props: FullWindowProps) {
  const { ref, title, n, noun, about = null, isShown, isBusy = false, closeLabel = 'Close', onClose, children } = props;
  const toggle = useRef<HTMLButtonElement>(null);
  const { isFull, room, grow, shrink, onClosed } = useFullWindow(ref, toggle);
  const hasToggle = isShown || isFull;
  const hasBar = about !== null || hasToggle || onClose !== null;
  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (!isFull || event.key !== 'Tab') return;
    keepHere(event);
    trapTab(event, ref.current);
  };
  return (
    <div className="min-w-0" style={{ height: room }}>
      <dialog
        ref={ref}
        role={isFull ? undefined : 'group'}
        aria-label={`${title}, version ${n}`}
        aria-busy={isBusy}
        tabIndex={-1}
        data-full={isFull ? '' : undefined}
        className={cn('group/window text-foreground border-0 outline-none', isFull ? OVER_ALL : IN_PAGE)}
        onKeyDown={onKeyDown}
        onCancel={keepHere}
        onClose={(event) => {
          keepHere(event);
          onClosed();
        }}
      >
        {hasBar ? (
          <div className={BAR}>
            <div className="text-muted-foreground min-w-0 flex-1 text-xs">
              {isFull ? <h2 className="text-foreground truncate text-base font-semibold">{title}</h2> : null}
              {isFull ? <span>Version {n}</span> : null}
              {isFull && about !== null ? ' · ' : null}
              {about}
            </div>
            {hasToggle ? (
              <Button
                ref={toggle}
                type="button"
                variant={isFull ? 'outline' : 'ghost'}
                size="sm"
                className="pointer-coarse:h-11"
                onClick={isFull ? shrink : grow}
              >
                {isFull ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
                {isFull ? 'Back to the details' : 'Full window'}
                {isFull ? null : <span className="sr-only"> for {noun}</span>}
              </Button>
            ) : null}
            {onClose !== null && !isFull ? (
              <Button type="button" variant="ghost" size="sm" className="pointer-coarse:h-11" onClick={onClose}>
                <X aria-hidden="true" />
                {closeLabel}
                <span className="sr-only"> {noun}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className={BODY}>{children}</div>
      </dialog>
    </div>
  );
}

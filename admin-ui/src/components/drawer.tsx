// A modal right drawer on a native <dialog>: 36rem wide, the whole screen on a phone. Its footer stays in
// view; Tab stays inside; Escape, the close button and the backdrop call onClose. When it goes away, focus
// returns to what had it before it opened (the button that opened it).
import { X } from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';

import { Button } from '@/components/ui/button';
import { trapTab } from '@/lib/focus-trap';
import { cn } from '@/lib/utils';

interface DrawerProps {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  /** Under the title: a step list, a subtitle. */
  head?: ReactNode;
  /** The actions at the foot, kept in view. */
  footer?: ReactNode;
  /** CSS selector of what gets focus when the drawer opens (default: the close button). */
  initialFocus?: string;
  testId?: string;
  /** What takes files dropped on the drawer; `cover` lies over it while they are dragged. */
  drop?: Pick<ComponentProps<'dialog'>, 'onDragOver' | 'onDrop'> & { cover: ReactNode };
}

const DIALOG_CLASS = cn(
  'bg-card text-card-foreground fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-dvh w-full max-w-[36rem]',
  'border-l p-0 shadow-xl backdrop:bg-scrim open:flex open:flex-col max-sm:max-w-none max-sm:border-0',
);

const FOOT_CLASS = cn(
  'bg-card flex flex-wrap items-center gap-2 border-t px-6 py-4',
  'max-sm:px-4 max-sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]',
);

/** A click on the dialog element itself, outside its box: the backdrop. */
function onBackdrop(event: MouseEvent<HTMLDialogElement>, dialog: HTMLDialogElement | null): boolean {
  if (!dialog || event.target !== dialog) return false;
  const box = dialog.getBoundingClientRect();
  const { clientX: x, clientY: y } = event;
  return x < box.left || x > box.right || y < box.top || y > box.bottom;
}

/** Opens the dialog, focuses its first target, and gives focus back when it is closed. */
export function useModal(ref: RefObject<HTMLDialogElement | null>, initialFocus: string | undefined) {
  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog && !dialog.open) dialog.showModal();
    const first = (initialFocus && dialog?.querySelector<HTMLElement>(initialFocus)) || null;
    (first ?? dialog?.querySelector<HTMLElement>('[data-close]'))?.focus();
    return () => {
      if (dialog?.open) dialog.close();
      if (opener?.isConnected) opener.focus();
    };
    // Opened once: a later initialFocus does not move focus again.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}

export function Drawer({ title, onClose, children, head, footer, initialFocus, testId, drop }: DrawerProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useModal(ref, initialFocus);
  const trap = (event: KeyboardEvent<HTMLDialogElement>) => trapTab(event, ref.current);
  return (
    <dialog
      ref={ref}
      className={DIALOG_CLASS}
      aria-labelledby={titleId}
      data-testid={testId}
      onDragOver={drop?.onDragOver}
      onDrop={drop?.onDrop}
      onKeyDown={trap}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (onBackdrop(event, ref.current)) onClose();
      }}
    >
      <div className="flex items-start gap-3 border-b px-6 pt-5 pb-4 max-sm:px-4">
        <div className="grid min-w-0 flex-1 gap-3">
          <h2 id={titleId} className="text-xl wrap-anywhere">
            {title}
          </h2>
          {head}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="max-sm:size-11"
          aria-label="Close"
          data-close
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      <div
        className="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto px-6 pt-5 pb-6 max-sm:px-4"
        data-slot="drawer-body"
      >
        {children}
      </div>
      {footer ? (
        <div className={FOOT_CLASS} data-slot="drawer-footer">
          {footer}
        </div>
      ) : null}
      {drop?.cover}
    </dialog>
  );
}

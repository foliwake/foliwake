// shadcn/ui Dialog: the shadcn styling and part names, built on the native <dialog> (showModal) instead of
// Radix. Radix locks page scrolling by injecting a <style> element, which the admin's CSP
// (`default-src 'self'`) refuses; the native modal makes the page inert without one. Focus: the element
// named by `initialFocus` on open, Tab and Shift+Tab wrap inside (trapTab), Escape closes, and focus goes
// back to the opener on close.
import { XIcon } from 'lucide-react';
import { createContext, useContext, useEffect, useId, useRef, type ComponentProps, type ReactNode } from 'react';

import { trapTab } from '@/lib/focus-trap';

import { cn } from '@/lib/utils';

interface DialogState {
  close: () => void;
  titleId: string;
}

const DialogContext = createContext<DialogState | null>(null);

function useDialog(): DialogState {
  const state = useContext(DialogContext);
  if (!state) throw new Error('Dialog part outside <Dialog>');
  return state;
}

/** Renders its content only while `open`; `onOpenChange(false)` on Escape and the close button. */
function Dialog({ open, onOpenChange, children }: { open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) {
  const titleId = useId();
  if (!open) return null;
  return <DialogContext.Provider value={{ close: () => onOpenChange(false), titleId }}>{children}</DialogContext.Provider>;
}

/** The modal itself: a native <dialog> opened with showModal, focus trapped, with a close button. */
function DialogContent({
  className,
  children,
  initialFocus,
  showCloseButton = true,
  ...props
}: Omit<ComponentProps<'dialog'>, 'open'> & { initialFocus?: string; showCloseButton?: boolean }) {
  const { close, titleId } = useDialog();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    // The opener gets focus back when the dialog closes (the element is removed, so the browser's own restore does not apply).
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog && !dialog.open) dialog.showModal();
    if (dialog && initialFocus) dialog.querySelector<HTMLElement>(initialFocus)?.focus();
    return () => {
      if (dialog?.open) dialog.close();
      if (opener?.isConnected) opener.focus();
    };
    // Focus is placed once, when the dialog opens.
  }, []);
  return (
    <dialog
      ref={ref}
      data-slot="dialog-content"
      aria-labelledby={titleId}
      className={cn(
        'bg-popover text-popover-foreground backdrop:bg-black/50 fixed inset-0 m-auto grid max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100%-2rem)] gap-4 overflow-y-auto rounded-lg border p-6 shadow-lg sm:max-w-lg',
        className,
      )}
      onKeyDown={(event) => trapTab(event, ref.current)}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      {...props}
    >
      {children}
      {showCloseButton ? (
        <button
          type="button"
          data-slot="dialog-close"
          className="focus-visible:ring-ring absolute top-4 right-4 cursor-pointer rounded-xs opacity-70 transition-opacity outline-none hover:opacity-100 focus-visible:ring-2 [&_svg]:size-4"
          aria-label="Close dialog"
          onClick={close}
        >
          <XIcon aria-hidden="true" />
        </button>
      ) : null}
    </dialog>
  );
}

/** The dialog's heading area (title and optional text). */
function DialogHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="dialog-header" className={cn('flex flex-col gap-2 pr-6 text-left', className)} {...props} />;
}

/** The dialog's actions: stacked on narrow screens, right-aligned otherwise. */
function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="dialog-footer" className={cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)} {...props} />;
}

/** The dialog's name (an h2, linked by aria-labelledby). */
function DialogTitle({ className, ...props }: ComponentProps<'h2'>) {
  const { titleId } = useDialog();
  return <h2 id={titleId} data-slot="dialog-title" className={cn('text-lg leading-none font-semibold', className)} {...props} />;
}

export { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle };

// A modal with a title, a body and a footer of actions (default: Close), on the shadcn Dialog (native
// <dialog>). Escape and the close button call onClose.
import type { ComponentProps, ReactNode } from 'react';

import { cn } from '@/lib/utils';

import { Button } from './ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';

interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /** CSS selector of the element focused when the dialog opens (default: the browser's choice). */
  initialFocus?: string;
  testId?: string;
  /** What takes files dropped on the dialog. */
  drop?: Pick<ComponentProps<'dialog'>, 'onDragOver' | 'onDrop'>;
}

export function Modal({ title, onClose, children, footer, wide = false, initialFocus, testId, drop }: ModalProps) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className={cn(wide && 'sm:max-w-3xl')} initialFocus={initialFocus} data-testid={testId} {...drop}>
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 text-sm">{children}</div>
        <DialogFooter>
          {footer ?? (
            <Button type="button" variant="outline" onClick={onClose}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

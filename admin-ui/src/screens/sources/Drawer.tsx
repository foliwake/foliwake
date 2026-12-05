// The modal side panel of the Sources screen.
import { ChevronLeft, X } from 'lucide-react';
import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { trapTab } from '@/lib/focus-trap';
import { cn } from '@/lib/utils';

interface DrawerProps {
  title: ReactNode;
  subtitle: ReactNode;
  closeLabel: string;
  onClose: () => void;
  children: ReactNode;
  testId: string;
  source?: string;
  mode: 'source' | 'settings' | 'new';
  /** Before the title: the source's tile, or Back (Edit settings back to the status). */
  lead?: ReactNode;
  onBack?: () => void;
  /** The actions at the foot of the drawer, kept in view. */
  footer?: ReactNode;
  /** The status view is narrow; forms get the wide drawer. */
  narrow?: boolean;
}

function Head({ titleId, title, subtitle, closeLabel, onClose, lead, onBack }: DrawerProps & { titleId: string }) {
  return (
    <div className="flex items-start gap-3 px-6 pt-5 max-md:px-4">
      {onBack ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="-ml-2"
          aria-label="Back to status"
          onClick={onBack}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
      ) : (
        lead
      )}
      <div className="min-w-0 flex-1 [&_h2]:text-xl">
        <h2 id={titleId} className="wrap-anywhere">
          {title}
        </h2>
        <p className="text-muted-foreground text-[0.8125rem] wrap-anywhere" data-slot="drawer-subtitle">
          {subtitle}
        </p>
      </div>
      <Button type="button" variant="ghost" size="icon" aria-label={closeLabel} data-close onClick={onClose}>
        <X aria-hidden="true" />
      </Button>
    </div>
  );
}

/** A modal side panel (like the page drawer): Escape and the backdrop close it; Tab stays inside. */
export function Drawer(props: DrawerProps) {
  const { onClose, children, testId, source, mode, footer, narrow = false } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    dialog?.querySelector<HTMLElement>('[data-close]')?.focus();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);
  const trap = (event: KeyboardEvent<HTMLDialogElement>) => trapTab(event, ref.current);
  return (
    <dialog
      ref={ref}
      className={cn(
        'bg-card text-card-foreground fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-dvh w-full',
        'border-l p-0 shadow-xl backdrop:bg-scrim open:flex open:flex-col',
        narrow ? 'max-w-md' : 'max-w-2xl',
      )}
      aria-labelledby={titleId}
      data-testid={testId}
      data-source={source}
      data-mode={mode}
      onKeyDown={trap}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        // The backdrop: a click on the dialog element itself, outside its box.
        if (event.target !== ref.current) return;
        const box = ref.current.getBoundingClientRect();
        if (
          event.clientX < box.left ||
          event.clientX > box.right ||
          event.clientY < box.top ||
          event.clientY > box.bottom
        )
          onClose();
      }}
    >
      <Head {...props} titleId={titleId} />
      <div className="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto px-6 pt-4 pb-6 max-md:px-4">
        {children}
      </div>
      {footer ? (
        <div
          className={cn(
            'bg-card flex flex-wrap items-center gap-2 border-t px-6 py-4',
            'max-md:px-4 max-md:pb-[calc(0.75rem+env(safe-area-inset-bottom))]',
          )}
          data-slot="drawer-footer"
        >
          {footer}
        </div>
      ) : null}
    </dialog>
  );
}

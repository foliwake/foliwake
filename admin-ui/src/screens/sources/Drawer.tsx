// The modal side panel of the Sources screen.
import { X } from 'lucide-react';
import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { trapTab } from '@/lib/focus-trap';
import { cn } from '@/lib/utils';

/** A modal side panel (like the page drawer): Escape and the backdrop close it; Tab stays inside. */
export function Drawer({
  title,
  subtitle,
  closeLabel,
  onClose,
  children,
  testId,
  source,
  mode,
}: {
  title: ReactNode;
  subtitle: ReactNode;
  closeLabel: string;
  onClose: () => void;
  children: ReactNode;
  testId: string;
  source?: string;
  mode: 'source' | 'new';
}) {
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
        'bg-card text-card-foreground fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-dvh w-full max-w-2xl',
        'overflow-y-auto border-l p-0 shadow-xl backdrop:bg-black/40',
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
      <div className="grid gap-5 p-5 md:p-6">
        <div className="flex items-start justify-between gap-4 [&_h2]:text-xl">
          <div className="min-w-0">
            <h2 id={titleId} className="wrap-anywhere">
              {title}
            </h2>
            <p className="text-muted-foreground" data-slot="drawer-subtitle">
              {subtitle}
            </p>
          </div>
          <Button type="button" variant="ghost" size="icon" aria-label={closeLabel} data-close onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

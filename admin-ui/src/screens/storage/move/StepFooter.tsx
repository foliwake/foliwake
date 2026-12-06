// The foot of each step of "Move storage…": Cancel (step 1) or Back on the left, the step's action on the
// right. A step that cannot go on yet keeps its action focusable (`aria-disabled`) and says why next to it.
import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface StepFooterProps {
  /** Cancel on the first step, Back on the others. */
  left: { label: 'Cancel' | 'Back'; onClick: () => void };
  /** The action's words: Continue, or Move storage on the last step. */
  label: string;
  /** Why the action is not open yet; null: it is. */
  why: string | null;
  busy?: boolean;
  onGo: () => void;
}

export function StepFooter({ left, label, why, busy = false, onGo }: StepFooterProps) {
  const open = why === null && !busy;
  return (
    <>
      <button
        type="button"
        className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')}
        onClick={left.onClick}
      >
        {left.label}
      </button>
      <span className="flex-1" />
      {why === null ? null : (
        <p
          className="text-muted-foreground text-sm max-sm:order-first max-sm:basis-full"
          id="move-why-not"
          data-testid="move-why-not"
        >
          {why}
        </p>
      )}
      <button
        type="button"
        className={cn(buttonVariants(), 'max-sm:h-11', why !== null && 'opacity-50')}
        aria-disabled={open ? undefined : true}
        aria-describedby={why === null ? undefined : 'move-why-not'}
        onClick={() => (open ? onGo() : undefined)}
        data-testid="move-continue"
      >
        {busy ? <Spinner className="size-4" /> : null}
        {label}
      </button>
    </>
  );
}

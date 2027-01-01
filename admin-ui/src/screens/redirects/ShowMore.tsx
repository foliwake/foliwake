// The foot of a long list: how much of it is shown, and the button that reads the next part. A screen reader hears what
// was added. When the last part is there the button goes, and the keyboard goes to the count.
import { useEffect, useRef } from 'react';

import { amountText } from './words';

import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';

/** So many rows come at once: a list that shows more has had a foot. */
const PART = 100;

interface ShowMoreProps {
  shown: number;
  /** Null: the list does not know how long it is. */
  total: number | null;
  hasMore: boolean;
  isAdding: boolean;
  /** What the list holds, in the plural: "rows". */
  noun: string;
  onMore: () => void;
}

export function ShowMore({ shown, total, hasMore, isAdding, noun, onMore }: ShowMoreProps) {
  const amount = useRef<HTMLSpanElement>(null);
  const before = useRef({ shown, hasMore });
  const added = shown - before.current.shown;
  useEffect(() => {
    const hadMore = before.current.hasMore;
    before.current = { shown, hasMore };
    if (hadMore && !hasMore && document.activeElement === document.body) amount.current?.focus();
  }, [shown, hasMore]);
  if (!hasMore && shown <= PART) return null;
  const text = amountText(shown, total, hasMore);
  return (
    <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-3 text-sm">
      <span ref={amount} tabIndex={-1} className="outline-none" data-testid="amount">
        {text}
      </span>
      <span role="status" className="sr-only">
        {added > 0 ? `${added} more ${noun}, ${text}` : ''}
      </span>
      {hasMore ? (
        <Button type="button" variant="outline" aria-disabled={isAdding} onClick={isAdding ? undefined : onMore}>
          {isAdding ? <Spinner /> : null}
          Show more
        </Button>
      ) : null}
    </div>
  );
}

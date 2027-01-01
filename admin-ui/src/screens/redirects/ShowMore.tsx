// The foot of a long list: how much of it is shown, and the button that reads the next part. A screen reader hears what
// was added. When the last part is there the button goes, and the keyboard goes to the count.
import { useEffect, useRef } from 'react';

import { amountText } from './words';

import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';

interface ShowMoreProps {
  shown: number;
  total: number;
  hasMore: boolean;
  isAdding: boolean;
  /** What the list holds, in the plural: "rows". */
  noun: string;
  onMore: () => void;
}

export function ShowMore({ shown, total, hasMore, isAdding, noun, onMore }: ShowMoreProps) {
  const amount = useRef<HTMLSpanElement>(null);
  const before = useRef({ shown, hasMore });
  // A list that once had more keeps its foot, so the count that got the keyboard stays.
  const wasLong = useRef(hasMore);
  if (hasMore) wasLong.current = true;
  const added = shown - before.current.shown;
  useEffect(() => {
    const hadMore = before.current.hasMore;
    before.current = { shown, hasMore };
    if (hadMore && !hasMore && document.activeElement === document.body) amount.current?.focus();
  }, [shown, hasMore]);
  if (!wasLong.current) return null;
  return (
    <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-3 text-sm">
      <span ref={amount} tabIndex={-1} className="outline-none" data-testid="amount">
        {amountText(shown, total)}
      </span>
      <span role="status" className="sr-only">
        {added > 0 ? `${added} more ${noun}, ${amountText(shown, total)}` : ''}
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

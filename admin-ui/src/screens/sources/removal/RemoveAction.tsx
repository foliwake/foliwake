// «Remove source…» at the foot of a paused source's drawer, or who can do it.
import type { SourceView } from '../../../api/types';
import { isRemovalOffered } from './removed-rows';

import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

interface RemoveActionProps {
  source: SourceView;
  /** Null: not known. */
  isAllowed: boolean | null;
  onRemove: () => void;
}

export function RemoveAction({ source, isAllowed, onRemove }: RemoveActionProps) {
  if (isAllowed === null || !isRemovalOffered(source)) return null;
  if (!isAllowed) {
    return (
      <p className="text-muted-foreground w-full text-xs" data-testid={`source-remove-who-${source.id}`}>
        Only an admin of this site can remove a source for good.
      </p>
    );
  }
  return (
    <button
      type="button"
      className={cn(textButtonClass, 'ml-auto underline')}
      onClick={onRemove}
      data-testid={`source-remove-${source.id}`}
    >
      Remove source…
    </button>
  );
}

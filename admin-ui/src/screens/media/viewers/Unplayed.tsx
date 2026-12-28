// What stands below a player that could not play: which version, the reason, and another try. The same words whatever
// was to be played.
import { Button } from '@/components/ui/button';

interface UnplayedProps {
  n: number;
  /** In words; null while nothing failed. */
  reason: string | null;
  again: () => void;
}

export function Unplayed({ n, reason, again }: UnplayedProps) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm empty:hidden">
      {reason === null ? null : (
        <>
          <span className="text-destructive">
            Version {n} does not play. {reason}
          </span>
          <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" onClick={again}>
            Try again
          </Button>
        </>
      )}
    </div>
  );
}

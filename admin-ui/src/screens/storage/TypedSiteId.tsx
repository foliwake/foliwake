// The site ID typed again before a step that cannot be taken back (start a move, remove the old copy), with a
// live "Matches the site ID." under it. Core checks the typed value again; this only gates the button.
import { Check } from 'lucide-react';

import { typedMatches } from './move/plan-texts';

import { Input } from '@/components/ui/input';
import { codeClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

interface TypedSiteIdProps {
  /** The input's id; its hint is `<id>-hint`. */
  id: string;
  site: string;
  typed: string;
  onTyped: (typed: string) => void;
}

export function TypedSiteId({ id, site, typed, onTyped }: TypedSiteIdProps) {
  const ok = typedMatches(typed, site);
  const hint = `${id}-hint`;
  return (
    <div className="grid gap-1.5 text-sm">
      <label htmlFor={id} className="font-medium">
        Type <code className={codeClass}>{site}</code> to confirm
      </label>
      <Input
        id={id}
        className="font-mono max-sm:h-11"
        value={typed}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={hint}
        onChange={(event) => onTyped(event.target.value)}
      />
      <p className={cn('flex items-center gap-1.5', ok ? 'text-success' : 'text-muted-foreground')} id={hint}>
        {ok ? <Check className="size-3.5" aria-hidden="true" /> : null}
        {ok ? 'Matches the site ID.' : 'The site ID, as in the address bar.'}
      </p>
    </div>
  );
}

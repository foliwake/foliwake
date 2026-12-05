// The saved confirmation of a redesigned form, once, next to its Save button: "Saved." and what must
// happen before it takes effect. It belongs to the form that saved (`what`) and goes when the screen is
// left, so no banner follows the editor to other screens.
import { CircleCheck } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { useApp } from '../app-context';

import { codeClass } from '@/lib/classes';

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Drops the notice when the route changes (a remount after the save keeps it). */
function useDismissOnLeave(siteId: string, dismiss: (key: string) => void) {
  const mountHash = useRef(window.location.hash);
  useEffect(
    () => () => {
      if (window.location.hash !== mountHash.current) dismiss(siteId);
    },
    [dismiss, siteId],
  );
}

export function InlineSaved({ siteId, what, after = '' }: { siteId: string; what: string; after?: string }) {
  const { saved, dismissSaved } = useApp();
  const notice = saved[siteId];
  useDismissOnLeave(siteId, dismissSaved);
  if (!notice || notice.what !== what) return null;
  const { restart, nextSteps } = notice.response;
  return (
    <div className="grid gap-1" role="status" data-testid="saved-notice" data-unchanged={notice.unchanged || undefined}>
      <p className="text-success inline-flex items-center gap-1.5 font-medium">
        <CircleCheck className="size-4" aria-hidden="true" />
        {notice.unchanged ? 'Nothing changed.' : `Saved.${after ? ` ${after}` : ''}`}
      </p>
      {restart.length ? (
        <ul className="text-muted-foreground grid gap-1 text-xs" data-testid="restart-requirements">
          {restart.map((item) => (
            <li key={`${item.action}-${item.reason}`}>
              {capitalized(item.action)}: {item.reason}
              {item.command ? <code className={`${codeClass} ml-1`}>{item.command}</code> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {nextSteps.length ? (
        <ul className="text-muted-foreground grid gap-1 text-xs" data-testid="next-steps">
          {nextSteps.map((step) => (
            <li key={step}>
              Next: <code className={codeClass}>{step}</code>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

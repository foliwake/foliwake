// Unfinished setups in the sidebar: each resumes its setup page (never the
// publishing dashboard). Minimal entry until the site switcher is rewired.
import { useEffect, useState } from 'react';

import { useApp } from '../../app-context';
import type { DraftSummary } from '../../api/types';
import { setupHash } from '../../routes';

export function DraftLinks({ current, refreshKey }: { current: string | null; refreshKey: string }) {
  const { api } = useApp();
  const [drafts, setDrafts] = useState<DraftSummary[]>([]);
  useEffect(() => {
    let cancelled = false;
    api.drafts().then(
      (r) => {
        if (!cancelled) setDrafts(r.drafts);
      },
      () => {
        if (!cancelled) setDrafts([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, refreshKey]);
  if (drafts.length === 0) return null;
  return (
    <div className="grid gap-1" data-testid="draft-links">
      <span className="text-muted-foreground px-2.5 text-[11px] font-semibold tracking-wider uppercase">Unfinished setups</span>
      <ul className="grid gap-0.5">
        {drafts.map((d) => (
          <li key={d.id}>
            <a
              className="hover:bg-sidebar-accent aria-[current=page]:bg-sidebar-accent grid rounded-md px-2.5 py-1.5 text-sm font-medium"
              href={setupHash(d.id)}
              aria-current={current === d.id ? 'page' : undefined}
            >
              {d.name || d.siteId || 'Untitled website'}
              <small className="text-muted-foreground text-xs font-normal">{d.finalized ? 'Added · finish preview' : 'Continue setup'}</small>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

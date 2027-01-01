// «Needs attention» on Pages (it was Overview's): shown only when something needs someone. One plain sentence
// and one fix per item; held up (a rate limit, a source waiting for its first push, new code waiting) is
// amber, a real failure crimson, each with an icon so colour is never the only cue. A failed preview update
// is the detailed AttemptFailed notice of this block; the site's storage and a pending cache update keep
// their own notices on Pages and are not repeated here.
import { CircleAlert, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import type { CodeRolloutView, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import type { SitePath } from '../path/use-site-path';
import { type AttentionItem, type AttentionKind, attentionItems } from '../overview-attention';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** Said elsewhere on Pages: by SiteNotices, by AttemptFailed (inside this block) and by the delivery note. */
const SAID_ELSEWHERE: ReadonlySet<AttentionKind> = new Set(['unbound', 'preview-failed', 'cache-pending']);

/** Before the first preview the empty list says how pages arrive (EmptyPages.tsx): a new site has no problem. */
const isSaidElsewhere = (kind: AttentionKind, hasPreview: boolean): boolean =>
  SAID_ELSEWHERE.has(kind) || (kind === 'waiting-push' && !hasPreview);

/** The code rollout, read with the release view (only for «new code waits for its release»). */
export function useRollout(site: SiteView) {
  const { api } = useApp();
  const [rollout, setRollout] = useState<CodeRolloutView | null>(null);
  const load = useCallback(() => {
    if (site.problem) return;
    api.codeRollout(site.id).then(setRollout, () => setRollout(null));
  }, [api, site.id, site.problem]);
  useEffect(() => load(), [load]);
  return { rollout, load };
}

const TONE = {
  held: { box: 'bg-warning-surface border-warning/40', icon: 'text-warning', Icon: TriangleAlert },
  failed: { box: 'bg-danger-surface border-destructive/40', icon: 'text-destructive', Icon: CircleAlert },
};

function Item({ item }: { item: AttentionItem }) {
  const tone = TONE[item.tone];
  return (
    <li
      className={cn('flex items-center gap-3 rounded-xl border px-4 py-3 max-sm:flex-wrap', tone.box)}
      data-kind={item.kind}
      data-tone={item.tone}
    >
      <tone.Icon className={cn('size-5 shrink-0', tone.icon)} aria-hidden="true" />
      <p className="min-w-0 flex-1 text-sm">{item.text}</p>
      <Button asChild variant="outline" size="sm">
        <a href={item.href}>{item.action}</a>
      </Button>
    </li>
  );
}

export function NeedsAttention({
  site,
  view,
  rollout,
  failed,
}: {
  site: SiteView;
  view: SitePath['view'];
  rollout: CodeRolloutView | null;
  /** The failed preview update, in full (AttemptFailed), or null. */
  failed: ReactNode;
}) {
  const ready = rollout?.available ? rollout : null;
  const items = attentionItems(site, view, ready).filter((item) => !isSaidElsewhere(item.kind, Boolean(view?.preview)));
  if (items.length === 0 && !failed) return null;
  return (
    <section aria-label="Needs attention" className="mb-6 grid gap-2" data-testid="needs-attention">
      {failed}
      {items.length ? (
        <ul className="grid gap-2" data-testid="attention-items">
          {items.map((item) => (
            <Item key={item.text} item={item} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

// One card of the path (design 2026-11-13 §2, icons 2026-11-16 §3): the state cluster and the title,
// the facts, one action with its visible reason. The three steps of the strip are PathCards in an
// ordered list (StepCard); Overview's Code card is a PathCard of its own, next to the strip.
import { ArrowDown, ArrowRight, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import type { Tone } from '@/components/icons';
import { StatusIcon } from '@/components/status-icon';
import { cn } from '@/lib/utils';

export interface PathCardProps {
  title: string;
  icon: LucideIcon;
  tone: Tone;
  children: ReactNode;
  action?: ReactNode;
  /** Why the action is disabled (shown next to it, the action's aria-describedby). */
  reason?: string | null;
  reasonId?: string;
  /** The test ID of the card's reason line (`${testId}-reason`). */
  testId: string;
  className?: string;
}

export function PathCard({ title, icon, tone, children, action, reason, reasonId, testId, className }: PathCardProps) {
  const cardClass = 'bg-card text-card-foreground flex w-full min-w-0 flex-col gap-3 rounded-xl border p-4 shadow-xs';
  return (
    <div className={cn(cardClass, className)}>
      <div className="flex items-center gap-2.5">
        <StatusIcon kind={icon} tone={tone} />
        <h3 className="min-w-0 text-sm font-semibold">{title}</h3>
      </div>
      <div className="grid min-w-0 flex-1 content-start gap-1 text-sm">{children}</div>
      <div className="grid gap-1">
        {action}
        {reason ? (
          <p id={reasonId} className="text-muted-foreground text-xs" data-testid={`${testId}-reason`}>
            {reason}
          </p>
        ) : null}
      </div>
    </div>
  );
}

const ARROW_PLACE = cn(
  'text-primary/60 absolute z-10',
  'max-md:top-full max-md:left-1/2 max-md:-translate-x-1/2 max-md:py-0.5',
  'md:top-1/2 md:-right-4 md:-translate-y-1/2',
);

/** A numbered step of the strip: an item of its ordered list, with the decorative arrow to the next one. */
export function StepCard({ n, state, ...card }: PathCardProps & { n: number; state: string }) {
  return (
    <li className="relative flex min-w-0" data-testid={card.testId} data-state={state}>
      <PathCard {...card} title={`${n} · ${card.title}`} />
      {n < 3 ? (
        <span aria-hidden="true" className={ARROW_PLACE}>
          <ArrowDown className="size-5 md:hidden" />
          <ArrowRight className="hidden size-5 md:block" />
        </span>
      ) : null}
    </li>
  );
}

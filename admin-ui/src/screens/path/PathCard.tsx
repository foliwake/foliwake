// One card of the path (design 2026-11-13 §2, icons 2026-11-16 §3): the state cluster and the title,
// the facts, one action with its visible reason. The three steps of the strip are PathCards in an
// ordered list (StepCard); Overview's Code card is a PathCard of its own, next to the strip.
//
// The strip is one ruled sheet (admin-ui/DESIGN.md, "The proof strip"): three columns joined by a
// register line that runs from each step's state cluster to the next, inked in the step's state.
import { ChevronRight, type LucideIcon } from 'lucide-react';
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

const CARD_CLASS = 'bg-card text-card-foreground flex w-full min-w-0 flex-col gap-3 rounded-xl border p-4';

/** The cluster and the title; `rule` is drawn between them on the strip (the register line). */
function CardHead({ title, icon, tone, rule }: { title: string; icon: LucideIcon; tone: Tone; rule?: ReactNode }) {
  if (!rule) {
    return (
      <div className="flex items-center gap-2.5">
        <StatusIcon kind={icon} tone={tone} />
        <h3 className="min-w-0 text-sm font-semibold">{title}</h3>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2.5 md:grid">
      <div className="flex items-center gap-2.5">
        <StatusIcon kind={icon} tone={tone} />
        {rule}
      </div>
      <h3 className="min-w-0 text-sm font-semibold">{title}</h3>
    </div>
  );
}

function PathCardBody({
  title,
  icon,
  tone,
  children,
  action,
  reason,
  reasonId,
  testId,
  className,
  rule,
}: PathCardProps & { rule?: ReactNode }) {
  return (
    <div className={cn(CARD_CLASS, className)}>
      <CardHead title={title} icon={icon} tone={tone} rule={rule} />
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

export function PathCard(props: PathCardProps) {
  return <PathCardBody {...props} />;
}

/** The ink of the register line after a step: green where the work went through, vermilion where it waits. */
const RULE_INK: Record<Tone, string> = {
  ok: 'bg-primary text-primary',
  running: 'bg-primary text-primary',
  quiet: 'bg-border text-muted-foreground',
  empty: 'bg-border text-muted-foreground',
  changed: 'bg-mark text-mark',
  waiting: 'bg-mark text-mark',
  warning: 'bg-warning text-warning',
  error: 'bg-destructive text-destructive',
  failed: 'bg-destructive text-destructive',
};

/** Decorative: the step's state is said in its text. On narrow screens the steps stack and the line is not drawn. */
function RegisterRule({ tone, last }: { tone: Tone; last: boolean }) {
  if (last) return <span aria-hidden="true" className="bg-border hidden h-px flex-1 md:block" />;
  const [line, arrow] = RULE_INK[tone].split(' ');
  return (
    <span aria-hidden="true" className="-mr-5 hidden flex-1 items-center md:flex">
      <span className={cn('h-0.5 flex-1', line)} />
      <ChevronRight className={cn('-ml-2 size-4 shrink-0', arrow)} strokeWidth={2.5} />
    </span>
  );
}

/** The strip's list: one sheet, three ruled columns on wide screens, stacked rows on narrow ones. */
export const STEP_LIST_CLASS = cn(
  'bg-card text-card-foreground grid overflow-hidden rounded-xl border',
  'divide-y md:grid-cols-3 md:divide-x md:divide-y-0',
);

/** A numbered step of the strip: an item of its ordered list, a column of the sheet. */
export function StepCard({ n, state, ...card }: PathCardProps & { n: number; state: string }) {
  return (
    <li className="flex min-w-0" data-testid={card.testId} data-state={state}>
      <PathCardBody
        {...card}
        title={`${n} · ${card.title}`}
        className={cn('rounded-none border-0 bg-transparent p-5', card.className)}
        rule={<RegisterRule tone={card.tone} last={n === 3} />}
      />
    </li>
  );
}

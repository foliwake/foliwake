// What the stations of the Pages strip are made of (ProofStrip.tsx). Their layout follows the width of the strip, not
// of the window: the rail beside it takes its share, so a narrow window leaves the strip narrower than a phone held
// sideways.
import type { ReactNode } from 'react';

import { ICON } from '@/components/icons';
import { linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const STATION = cn(
  'flex min-w-0 gap-3 p-5 @max-xl:not-first:border-t',
  '@xl:flex-col @xl:gap-2 @xl:not-first:border-l',
);

/** The large number, time or date of a station. */
export const FIGURE = 'font-display text-5xl leading-none font-[450] @4xl:text-6xl';

interface StationProps {
  testId: string;
  state: string;
  head: ReactNode;
  title: string;
  children: ReactNode;
}

export function Station({ testId, state, head, title, children }: StationProps) {
  return (
    <li className={STATION} data-testid={testId} data-state={state}>
      {head}
      <div className="grid min-w-0 content-start gap-1.5">
        <h3 className="text-muted-foreground text-sm font-semibold">{title}</h3>
        {children}
      </div>
    </li>
  );
}

export function OpenLink({ href, label, kind }: { href: string; label: string; kind: string }) {
  return (
    <a
      className={cn(linkClass, 'inline-flex w-fit items-center gap-1 text-sm underline')}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-link={kind}
    >
      {label}
      <ICON.external className="size-3.5" aria-hidden="true" />
    </a>
  );
}

// The proofreader's marks of the dashboard, drawn in the icon stroke: the register mark (a step of the
// source → preview → live path, a version on the History thread), the caret (something changed or comes
// back) and the dele (something goes). Decorative: the word next to each mark carries its meaning.
import type { SVGProps } from 'react';

import { cn } from '@/lib/utils';

type MarkProps = SVGProps<SVGSVGElement>;

/** A register mark: a ring on a cross. `fill` paints the ring's inside (the row behind it, by default). */
export function RegisterMark({ className, fill = 'var(--card)', ...props }: MarkProps & { fill?: string }) {
  return (
    <svg viewBox="0 0 28 28" aria-hidden="true" className={cn('size-7 shrink-0', className)} {...props}>
      <circle cx="14" cy="14" r="7" fill={fill} stroke="currentColor" strokeWidth="1.6" />
      <path d="M14 2v24 M2 14h24" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

/** The caret: inserted, changed, back. */
export function CaretMark({ className, ...props }: MarkProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn('size-4 shrink-0', className)} {...props}>
      <path
        d="M5 19L12 5l7 14"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The dele: taken out. */
export function DeleMark({ className, ...props }: MarkProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn('size-4 shrink-0', className)} {...props}>
      <path
        d="M3 15h10c3 0 5-1.6 5-3.6S16.6 8 15 8s-3.2 1.4-2.6 3.6c.4 1.6 2.6 3.4 5.6 3.4h3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

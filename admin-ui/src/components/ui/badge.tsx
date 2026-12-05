import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';

import { cn } from '@/lib/utils';

// shadcn/ui Badge with the dashboard's status tones (good / warning / info / danger) added as variants,
// and the two inks of DESIGN.md: changed (vermilion: a change waiting to go live) and code (process cyan).
const badgeVariants = cva(
  'inline-flex items-center justify-center rounded-sm border px-2 py-0.5 text-xs font-medium w-fit whitespace-nowrap shrink-0 [&>svg]:size-3 gap-1 [&>svg]:pointer-events-none',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground',
        secondary: 'border-transparent bg-secondary text-secondary-foreground',
        outline: 'text-foreground',
        good: 'border-transparent bg-info-surface text-success',
        warning: 'border-transparent bg-warning-surface text-warning',
        info: 'border-transparent bg-accent text-accent-foreground',
        danger: 'border-transparent bg-danger-surface text-destructive',
        neutral: 'border-transparent bg-muted text-muted-foreground',
        changed: 'border-transparent bg-mark-surface text-mark',
        code: 'border-transparent bg-process-surface text-process',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

/** A short status label; `variant` is the tone (the dashboard adds good / warning / info / danger / neutral / changed / code). */
function Badge({ className, variant, asChild = false, ...props }: ComponentProps<'span'> & VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'span';
  return <Comp data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge };

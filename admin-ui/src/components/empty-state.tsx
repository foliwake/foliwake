// An empty list or table (design 2026-11-16 §4.2): one muted 24 px icon above the sentence, so emptiness
// reads as a state rather than a broken layout. The sentence (and an optional action) is the content.
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { TONE_ICON, TONE_TEXT, type Tone } from './icons';

import { cn } from '@/lib/utils';

export function EmptyState({ icon, tone = 'empty', testId, className, children }: { icon?: LucideIcon; tone?: Tone; testId?: string; className?: string; children: ReactNode }) {
  const Icon = icon ?? TONE_ICON[tone];
  return (
    <div data-testid={testId} className={cn('text-muted-foreground grid justify-items-center gap-2 px-4 py-8 text-center text-sm', className)}>
      <Icon aria-hidden="true" className={cn('size-6', TONE_TEXT[tone])} />
      <p>{children}</p>
    </div>
  );
}

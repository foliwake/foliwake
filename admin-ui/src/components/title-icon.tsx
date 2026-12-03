// A heading's icon (design 2026-11-16 §4.2): the first child of an `h1|h2|h3` (or CardTitle) laid out
// `flex items-center gap-2`. An svg without text or <title>: the heading's accessible name is unchanged.
import type { LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

export function TitleIcon({ icon: Icon, className }: { icon: LucideIcon; className?: string }) {
  return <Icon aria-hidden="true" className={cn('text-muted-foreground size-5 shrink-0', className)} />;
}

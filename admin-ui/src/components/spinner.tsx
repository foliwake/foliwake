// The one running indicator (design 2026-11-16 §4.2): decorative, and still when the user asks for reduced motion.
import { LoaderCircle } from 'lucide-react';

import { cn } from '@/lib/utils';

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle aria-hidden="true" className={cn('shrink-0 motion-safe:animate-spin', className)} />;
}

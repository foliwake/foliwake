// The Foliwake lockup (design/brand-src): the plant mark for the theme, then the wordmark. Composed in the
// page, not a flat image, so it follows light and dark (the wordmark turns cream on dark).
import markOnDark from '../assets/foliwake-mark-on-dark.svg';
import markOnLight from '../assets/foliwake-mark-on-light.svg';
import wordmark from '../assets/foliwake-wordmark.svg';

import { cn } from '@/lib/utils';

export function Lockup({ className }: { className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      <img src={markOnLight} alt="" width="22" height="31" className="h-7 w-auto dark:hidden" />
      <img src={markOnDark} alt="" width="22" height="31" className="hidden h-7 w-auto dark:block" />
      <img src={wordmark} alt="Foliwake" width="100" height="22" className="h-5 w-auto dark:brightness-0 dark:invert dark:sepia-[.15]" />
    </span>
  );
}

export function Brand() {
  return (
    <div className="flex items-center gap-2">
      <Lockup />
      <span className="text-muted-foreground rounded border px-1.5 py-px text-[10px] font-semibold tracking-wide uppercase">admin</span>
    </div>
  );
}

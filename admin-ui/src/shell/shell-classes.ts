// Classes of the shell's controls (rail links, topbar buttons, popovers). Targets are at least 36 px on a
// mouse and 44 px on touch; focus is the 3 px leaf ring of every control.
import { cn } from '@/lib/utils';

const focusRing = 'outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

/** A rail destination: hover tints the rail; the current page is a sheet with a rule and leaf ink. */
export const railLink = cn(
  'flex min-h-9 items-center gap-3 rounded-md border border-transparent px-2.5 py-1.5 font-medium',
  'text-sidebar-foreground/85 max-md:min-h-11 pointer-coarse:min-h-11 [&_svg]:size-[1.125rem] [&_svg]:shrink-0',
  'not-aria-[current=page]:hover:bg-sidebar-accent not-aria-[current=page]:hover:text-sidebar-foreground',
  'aria-[current=page]:bg-card aria-[current=page]:border-sidebar-border aria-[current=page]:text-primary',
  'aria-[current=page]:font-semibold',
  focusRing,
);

/** A rail destination that cannot be opened yet (no site to open it for). */
export const railLinkOff = cn(
  'flex min-h-9 items-center gap-3 rounded-md px-2.5 py-1.5 font-medium text-muted-foreground',
  'max-md:min-h-11 pointer-coarse:min-h-11 [&_svg]:size-[1.125rem] [&_svg]:shrink-0',
);

/** A topbar button that opens a popover (site switcher, account). */
export const topbarTrigger = cn(
  'inline-flex min-h-11 min-w-0 cursor-pointer items-center gap-2.5 rounded-lg border border-transparent',
  'px-1.5 py-1 text-left hover:bg-sidebar-accent',
  focusRing,
);

/** The popover sheet under a topbar button; on a phone it spans the screen below the topbar. */
export const popoverPanel = cn(
  'bg-popover text-popover-foreground absolute top-[calc(100%+6px)] z-40 grid w-72 rounded-xl border p-2',
  'shadow-[0_12px_32px_-12px_rgb(23_32_27/0.25)] max-md:fixed max-md:inset-x-3 max-md:top-16 max-md:w-auto',
);

/** A row of a popover: a link or a button, full width. */
export const popoverItem = cn(
  'flex min-h-10 w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1 text-left font-medium',
  'hover:bg-accent focus-visible:bg-accent pointer-coarse:min-h-11',
  focusRing,
);

/** The small heading of a popover group. */
export const popoverHead = 'text-muted-foreground px-2 pt-2 pb-1 text-xs font-semibold';

/** The square initial of a site. */
export const siteTile = cn(
  'bg-primary text-primary-foreground inline-grid size-8 shrink-0 place-items-center rounded-md',
  'text-sm font-semibold max-md:size-7',
);

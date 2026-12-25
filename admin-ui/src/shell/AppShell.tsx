// The workspace frame: a rail (brand and destinations) beside a column of the topbar (menu, site, running
// work, account) and the content. The content is centred in the area right of the rail, at most as wide as
// its screen needs; narrower windows give it the whole area. At phone width (767 px and below) the rail is
// a sheet opened from the topbar's menu button, and a sticky action bar can hold a screen's main action.
import { Menu } from 'lucide-react';
import { useState, type ReactNode, type RefObject } from 'react';

import markOnDark from '../assets/foliwake-mark-on-dark.svg';
import markOnLight from '../assets/foliwake-mark-on-light.svg';
import { ActionBarProvider, ActionBarSlot } from './ActionBar';
import { usePhoneMenu } from './use-phone-menu';

import { cn } from '@/lib/utils';

/** How wide a screen's content may grow: Pages lists pages in columns, History has two panes. */
export type ContentWidth = 'graph' | 'pages' | 'history' | 'regular';

const WIDTH: Record<ContentWidth, string> = {
  graph: 'max-w-[96rem]',
  pages: 'max-w-[75rem]',
  history: 'max-w-[68rem]',
  regular: 'max-w-[60rem]',
};

// The rail's tone and rule run the full height, also past the sticky rail on long pages.
const railGround =
  'md:bg-[linear-gradient(to_right,var(--sidebar)_calc(15rem-1px),var(--sidebar-border)_0_15rem,transparent_0)]';

const railClass = cn(
  'bg-sidebar text-sidebar-foreground border-sidebar-border flex flex-col gap-6 border-r px-3.5 py-5',
  'md:sticky md:top-0 md:h-dvh md:overflow-y-auto',
  'max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-50 max-md:w-[min(18rem,85vw)] max-md:overflow-y-auto',
  'max-md:duration-300 max-md:ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none',
);

// Opening shows the sheet at once (so focus can move into it) and slides it in; closing hides it after the slide.
const railOpen = 'max-md:visible max-md:shadow-xl max-md:transition-[translate]';
const railClosed = 'max-md:invisible max-md:-translate-x-full max-md:transition-[translate,visibility]';

function SkipLink({ mainRef }: { mainRef?: RefObject<HTMLElement | null> }) {
  return (
    <a
      className="bg-card fixed -top-24 left-4 z-[60] rounded-md border px-3 py-2 shadow focus:top-3"
      href="#main"
      onClick={(event) => {
        event.preventDefault();
        mainRef?.current?.focus();
      }}
    >
      Skip to content
    </a>
  );
}

function PhoneBrand() {
  return (
    <span className="inline-flex px-1 md:hidden" aria-hidden="true">
      <img src={markOnLight} alt="" width="18" height="25" className="h-6 w-auto dark:hidden" />
      <img src={markOnDark} alt="" width="18" height="25" className="hidden h-6 w-auto dark:block" />
    </span>
  );
}

function MenuButton({ menu }: { menu: ReturnType<typeof usePhoneMenu> }) {
  return (
    <button
      ref={menu.button}
      type="button"
      className={cn(
        'hover:bg-sidebar-accent inline-grid size-11 shrink-0 cursor-pointer place-items-center rounded-md md:hidden',
        'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px]',
      )}
      aria-label="Menu"
      aria-expanded={menu.open}
      aria-controls="rail"
      data-testid="menu-button"
      onClick={menu.toggle}
    >
      <Menu className="size-5" aria-hidden="true" />
    </button>
  );
}

export function AppShell({
  rail,
  topbar,
  width = 'regular',
  mainRef,
  children,
}: {
  rail: ReactNode;
  /** The topbar after the menu button: the site switcher, running work and the account. */
  topbar: ReactNode;
  width?: ContentWidth;
  mainRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const menu = usePhoneMenu();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <div className={cn('bg-background min-h-dvh md:grid md:grid-cols-[15rem_minmax(0,1fr)]', railGround)}>
      <SkipLink mainRef={mainRef} />
      <aside
        id="rail"
        ref={menu.rail}
        aria-label="Site"
        className={cn(railClass, menu.open ? railOpen : railClosed)}
        onKeyDown={menu.onKeyDown}
        onClick={menu.onRailClick}
      >
        {rail}
      </aside>
      {menu.open ? (
        <div className="bg-scrim fixed inset-0 z-40 md:hidden" data-testid="menu-scrim" onClick={menu.close} />
      ) : null}
      <div className="flex min-w-0 flex-col" inert={menu.open || undefined}>
        <header
          className={cn(
            'bg-background sticky top-0 z-30 flex min-h-[3.75rem] items-center gap-3 border-b px-8 py-2',
            'max-md:min-h-14 max-md:gap-1 max-md:px-3',
          )}
        >
          <MenuButton menu={menu} />
          <PhoneBrand />
          {topbar}
        </header>
        <ActionBarProvider slot={slot}>
          <main
            id="main"
            ref={mainRef}
            tabIndex={-1}
            className={cn(
              'shell-main mx-auto w-full min-w-0 flex-1 px-8 pt-7 pb-16 outline-none max-md:px-4 max-md:pt-5',
              WIDTH[width],
            )}
          >
            {children}
          </main>
        </ActionBarProvider>
        <ActionBarSlot slotRef={setSlot} />
      </div>
    </div>
  );
}

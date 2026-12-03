// The selected site stays visible; its menu lists the sites and "Add site" (the setup page). Escape
// closes the menu and returns focus to the button. A disclosure of links (not a Radix menu): the sites
// are ordinary links, so they open in a new tab and keep their place in the tab order.
import { ChevronsUpDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { useApp } from '../app-context';
import { setupHash, siteHash, type Section } from '../routes';

import { ICON } from '@/components/icons';
import { cn } from '@/lib/utils';

export function SiteSwitcher({ selectedId, section, setup }: { selectedId: string | null; section: Section | null; setup: boolean }) {
  const { project, navigate } = useApp();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const summary = project.sites.find((s) => s.id === selectedId);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      if (!menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', outside);
    (menu.current?.querySelector<HTMLElement>('a[aria-current]') ?? menu.current?.querySelector<HTMLElement>('a, button'))?.focus();
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);
  const close = (focus: boolean) => {
    setOpen(false);
    if (focus) button.current?.focus();
  };
  const label = setup ? 'New site' : (selectedId ?? 'No site');
  const state = setup ? 'Setting up' : summary?.problem ? 'Needs attention' : 'Switch site';
  return (
    <div
      className="relative"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          close(true);
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="hover:bg-sidebar-accent focus-visible:ring-ring/50 flex w-full cursor-pointer items-center gap-2.5 rounded-lg border bg-card p-2 text-left shadow-xs outline-none focus-visible:ring-[3px]"
        data-testid="site-switcher"
        aria-expanded={open}
        aria-controls="site-menu"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="bg-primary text-primary-foreground flex size-8 shrink-0 items-center justify-center rounded-md text-sm font-semibold" aria-hidden="true">
          {label.slice(0, 1).toUpperCase()}
        </span>
        <span className="grid min-w-0 flex-1 leading-tight">
          <strong className="truncate text-sm font-semibold" data-testid="site-name">
            {label}
          </strong>
          <small className={cn('text-xs', summary?.problem && !setup ? 'text-warning' : 'text-muted-foreground')}>{state}</small>
        </span>
        <ChevronsUpDown className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </button>
      {open ? (
        <div className="bg-popover text-popover-foreground absolute inset-x-0 top-full z-40 mt-1 rounded-lg border p-1 shadow-md" id="site-menu" ref={menu} role="group" aria-label="Sites">
          <ul>
            {selectedId && !summary ? (
              <li>
                <span className="text-muted-foreground block px-2 py-1.5 text-sm">{selectedId} (unknown)</span>
              </li>
            ) : null}
            {project.sites.map((s) => (
              <li key={s.id}>
                <a
                  className="hover:bg-accent focus-visible:bg-accent aria-[current]:text-primary flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm outline-none aria-[current]:font-semibold"
                  data-site={s.id}
                  href={siteHash(s.id, section ?? 'pages')}
                  aria-current={s.id === selectedId ? 'true' : undefined}
                  onClick={() => close(false)}
                >
                  {s.id}
                  {s.problem ? <small className="text-warning"> (problem)</small> : null}
                </a>
              </li>
            ))}
          </ul>
          <div className="bg-border -mx-1 my-1 h-px" />
          <button
            type="button"
            className="hover:bg-accent focus-visible:bg-accent text-primary flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium outline-none"
            onClick={() => {
              close(false);
              navigate(setupHash());
            }}
          >
            <ICON.add className="size-4 shrink-0" aria-hidden="true" />
            Add site
          </button>
        </div>
      ) : null}
    </div>
  );
}

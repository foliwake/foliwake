// The account in the topbar: who is signed in and their role (said once, here), the theme, this account's
// signed-in computers (each with Sign out), Sign out and which engine the server runs.
import { ChevronDown, Laptop, LogOut } from 'lucide-react';

import type { CoreClient } from '../api/core';
import { CopyButton } from '../components/copy-button';
import { ACCOUNT_HASH } from '../routes';
import { AccountComputers } from './AccountComputers';
import { popoverItem, popoverPanel, topbarTrigger } from './shell-classes';
import { useTheme, type ThemeChoice } from './theme';
import { usePopover } from './use-popover';

import { cn } from '@/lib/utils';

const THEMES: [ThemeChoice, string][] = [
  ['light', 'Light'],
  ['dark', 'Dark'],
  ['system', 'System'],
];

const themeOption = cn(
  'grid min-h-9 flex-1 cursor-pointer place-items-center border-r font-medium last:border-r-0',
  'has-[:checked]:bg-accent has-[:checked]:text-primary has-[:checked]:font-semibold pointer-coarse:min-h-11',
  'has-[:focus-visible]:ring-ring/50 has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-inset',
);

function ThemePicker() {
  const { choice, setChoice } = useTheme();
  return (
    <fieldset className="border-input m-2 flex overflow-hidden rounded-md border" data-testid="theme-picker">
      <legend className="sr-only">Theme</legend>
      {THEMES.map(([value, label]) => (
        <label key={value} className={themeOption}>
          <input
            type="radio"
            name="theme"
            value={value}
            className="sr-only"
            checked={choice === value}
            onChange={() => setChoice(value)}
          />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

function Who({ email, role }: { email: string; role: string }) {
  return (
    <p className="mb-1 grid border-b px-2 pt-1 pb-2">
      <strong className="truncate font-semibold" data-testid="session-email">
        {email}
      </strong>
      <span className="text-muted-foreground text-xs" data-testid="session-role">
        {role}
      </span>
    </p>
  );
}

/** The line for a bug report. */
function EngineLine({ engine }: { engine: string }) {
  return (
    <p className="text-muted-foreground mt-1 flex items-center justify-between gap-2 border-t px-2 pt-2 pb-1 text-xs">
      <span className="min-w-0 break-words" data-testid="engine-version">
        Engine {engine}
      </span>
      <CopyButton text={`Foliwake engine ${engine}`} label="the engine version" />
    </p>
  );
}

interface AccountMenuProps {
  email: string;
  role: string;
  /** The version of the engine; empty: unknown. */
  engine: string;
  onSignOut: () => void;
  /** Lists the signed-in computers in the menu (left out: only the link to their screen). */
  core?: CoreClient;
}

export function AccountMenu({ email, role, engine, onSignOut, core }: AccountMenuProps) {
  const popover = usePopover();
  return (
    <div className="relative ml-auto" onKeyDown={popover.onKeyDown} data-testid="session-account">
      <button
        ref={popover.button}
        type="button"
        className={cn(topbarTrigger, 'gap-1')}
        data-testid="account-button"
        aria-label={`Account: ${email}`}
        aria-expanded={popover.open}
        aria-controls="account-menu"
        onClick={popover.toggle}
      >
        <span className="bg-muted inline-grid size-8 place-items-center rounded-full border font-semibold uppercase">
          {email.slice(0, 1) || '?'}
        </span>
        <ChevronDown className="text-muted-foreground size-4" aria-hidden="true" />
      </button>
      {popover.open ? (
        <div
          className={cn(popoverPanel, 'right-0')}
          id="account-menu"
          ref={popover.panel}
          role="group"
          aria-label="Account"
        >
          <Who email={email} role={role} />
          <ThemePicker />
          {core ? <AccountComputers core={core} /> : null}
          <a
            className={popoverItem}
            href={ACCOUNT_HASH}
            data-testid="nav-computers"
            onClick={() => popover.close(false)}
          >
            <Laptop className="size-4 shrink-0" aria-hidden="true" />
            {core ? 'All signed-in computers' : 'Signed-in computers'}
          </a>
          <div className="mt-1 border-t pt-1">
            <button type="button" className={cn(popoverItem, 'text-primary')} onClick={onSignOut}>
              <LogOut className="size-4 shrink-0" aria-hidden="true" />
              Sign out
            </button>
          </div>
          {engine ? <EngineLine engine={engine} /> : null}
        </div>
      ) : null}
    </div>
  );
}

// The account menu's signed-in computers: the CLI keys of this account (`foliwake login` on each
// computer), read when the menu opens, each with Sign out. The full list stays on its own screen.
import { Laptop } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import type { CliKey, CoreClient } from '../api/core';
import { day } from '@/lib/time';

import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/** How many computers the menu lists before it points to the full screen. */
const SHOWN = 4;

const message = (error: unknown) => (error instanceof Error ? error.message : 'The request failed.');

function ComputerRow({ computer, onSignOut }: { computer: CliKey; onSignOut: () => void }) {
  return (
    <li className="flex items-center gap-2 px-2 py-1.5" data-key={computer.id}>
      <Laptop className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      <span className="grid min-w-0 flex-1">
        <strong className="truncate font-medium">{computer.name}</strong>
        <span className="text-muted-foreground text-xs">Last used {day(new Date(computer.lastUsedAt))}</span>
      </span>
      <button
        type="button"
        className={cn(textButtonClass, 'text-xs')}
        aria-label={`Sign out ${computer.name}`}
        data-testid="menu-revoke-key"
        onClick={onSignOut}
      >
        Sign out
      </button>
    </li>
  );
}

export function AccountComputers({ core }: { core: CoreClient }) {
  const [keys, setKeys] = useState<CliKey[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setKeys(await core.keys());
      setError(null);
    } catch (failure) {
      setError(message(failure));
    }
  }, [core]);
  useEffect(() => void load(), [load]);
  const signOut = async (key: CliKey) => {
    try {
      await core.revokeKey(key.id);
    } catch (failure) {
      setError(message(failure));
    }
    await load();
  };
  return (
    <div className="mt-1 border-t pt-1" data-testid="menu-computers">
      <p className="text-muted-foreground px-2 pt-1 text-xs font-medium">Signed-in computers</p>
      {error ? (
        <p className="text-destructive px-2 py-1 text-xs" role="alert">
          {error}
        </p>
      ) : null}
      {keys && keys.length === 0 ? <p className="text-muted-foreground px-2 py-1 text-xs">None yet.</p> : null}
      {keys && keys.length > 0 ? (
        <ul>
          {keys.slice(0, SHOWN).map((key) => (
            <ComputerRow key={key.id} computer={key} onSignOut={() => void signOut(key)} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

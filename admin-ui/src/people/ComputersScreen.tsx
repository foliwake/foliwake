// Account › Signed-in computers: the CLI keys of the signed-in account
// (`foliwake login` on each computer). Revoking stops a key at its next request.
import { useCallback, useEffect, useState } from 'react';

import type { CliKey, CoreClient } from '../api/core';

import { buttonVariants } from '@/components/ui/button';
import { dataTableClass, panelClass, textButtonClass } from '@/lib/classes';

const when = (ms: number) => new Date(ms).toLocaleString();

export function ComputersScreen({ core }: { core: CoreClient }) {
  const [keys, setKeys] = useState<CliKey[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  const load = useCallback(async () => {
    try {
      setKeys(await core.keys());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not read the signed-in computers.');
    }
  }, [core]);

  useEffect(() => void load(), [load]);

  const act = async (work: () => Promise<unknown>, done: string) => {
    setNotice(null);
    let ok = false;
    try {
      await work();
      ok = true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The request failed.');
    }
    setConfirmAll(false);
    await load();
    if (ok) setNotice(done);
  };

  return (
    <section data-testid="computers-screen">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div className="grid gap-1">
          <h1 className="text-2xl font-semibold tracking-tight md:text-3xl">Signed-in computers</h1>
          <p className="text-muted-foreground text-sm">
            Computers where you ran <code>foliwake login</code>. A key ends 90 days after its last use, or when you revoke it here.
          </p>
        </div>
        {keys && keys.length > 0 ? (
          confirmAll ? (
            <span className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={buttonVariants({ variant: 'outline' })}
                data-testid="revoke-all-confirm"
                onClick={() => void act(() => core.revokeAllKeys(), 'Every computer was signed out.')}
              >
                Sign out {keys.length} computer{keys.length === 1 ? '' : 's'}
              </button>
              <button type="button" className={textButtonClass} onClick={() => setConfirmAll(false)}>
                Keep
              </button>
            </span>
          ) : (
            <button type="button" className={buttonVariants({ variant: 'outline' })} data-testid="revoke-all" onClick={() => setConfirmAll(true)}>
              Sign out everywhere
            </button>
          )
        ) : null}
      </div>
      {error ? <p className="text-destructive text-sm" role="alert">{error}</p> : null}
      {notice ? <p className="text-success text-sm" role="status" data-testid="computers-notice">{notice}</p> : null}
      <div className={panelClass}>
        {keys === null ? (
          <p className="text-muted-foreground" role="status">Loading…</p>
        ) : keys.length === 0 ? (
          <p className="text-muted-foreground p-4 text-sm" data-testid="no-computers">No computer is signed in with this account.</p>
        ) : (
          <table className={dataTableClass} data-testid="computers">
            <thead>
              <tr>
                <th>Computer</th>
                <th>Signed in</th>
                <th>Last used</th>
                <th>Ends</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {keys.map((key) => (
                <tr key={key.id} data-key={key.id}>
                  <td>
                    {key.name} <span className="text-muted-foreground text-xs">{key.client}</span>
                  </td>
                  <td>{when(key.createdAt)}</td>
                  <td>{when(key.lastUsedAt)}</td>
                  <td>{when(key.expiresAt)}</td>
                  <td>
                    <button
                      type="button"
                      className={textButtonClass}
                      data-testid="revoke-key"
                      onClick={() => void act(() => core.revokeKey(key.id), `${key.name} was signed out.`)}
                    >
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

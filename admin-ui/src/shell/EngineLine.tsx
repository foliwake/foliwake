// The last line of the account menu: which engine the server runs, for a bug report. It is read each time the menu
// opens, since the server may have been updated under an open dashboard; an older answer is never shown.
import { useEffect, useState } from 'react';

import type { AdminApi } from '../api/client';
import { CopyButton } from '../components/copy-button';

type Reading = { kind: 'reading' } | { kind: 'read'; engine: string } | { kind: 'failed' };

const TEXT = { reading: 'Engine: reading…', failed: 'Engine: the server did not say' };

function useEngine(api: AdminApi): Reading {
  const [reading, setReading] = useState<Reading>({ kind: 'reading' });
  useEffect(() => {
    let isShown = true;
    const show = (next: Reading) => isShown && setReading(next);
    api.engineVersion().then(
      (engine) => show(engine ? { kind: 'read', engine } : { kind: 'failed' }),
      () => show({ kind: 'failed' }),
    );
    return () => {
      isShown = false;
    };
  }, [api]);
  return reading;
}

export function EngineLine({ api }: { api: AdminApi }) {
  const reading = useEngine(api);
  return (
    <div className="text-muted-foreground mt-1 flex items-center justify-between gap-2 border-t px-2 pt-2 pb-1 text-xs">
      <span className="min-w-0 break-words" data-testid="engine-version" role="status">
        {reading.kind === 'read' ? `Engine ${reading.engine}` : TEXT[reading.kind]}
      </span>
      {reading.kind === 'read' ? (
        <CopyButton text={`Foliwake engine ${reading.engine}`} label="the engine version" />
      ) : null}
    </div>
  );
}

// In the account menu of who manages the installation: whether the server looks for newer engines, and when it did.
import { useEffect } from 'react';

import type { EngineCheckState } from '../api/types';
import type { EngineUpdates } from './use-engine-updates';

import { when } from '@/lib/time';

function textOf(check: EngineCheckState): string | null {
  switch (check.state) {
    case 'none':
      return null;
    case 'off':
      return 'Check for newer engines: off';
    case 'waiting':
      return 'Check for newer engines: not yet';
    case 'checked':
      return `Checked for newer engines: ${when(check.at)}`;
    case 'failed':
      return `The check for newer engines has failed since ${when(check.since)}`;
  }
}

export function EngineCheckLine({ updates: { news, reload } }: { updates: EngineUpdates }) {
  // This line is there only while the menu is open.
  useEffect(() => reload(), [reload]);
  const text = news && textOf(news.view.check);
  if (!text) return null;
  return (
    <p className="text-muted-foreground px-2 pb-1 text-xs" data-testid="engine-check">
      {text}
    </p>
  );
}

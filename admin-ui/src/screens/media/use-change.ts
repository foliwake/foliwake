// One change a dialog or form makes: it runs, is saved, is refused, or stays unknown until the same request is sent
// again. The request id belongs to what is sent: other content is another request.
import { useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { ItemChange, MediaChange, MediaItem } from '../../api/media-types';
import { newRequestId } from './request-id';
import { type ChangeOutcome, runChange } from './run-change';

export type Unsaved = Exclude<ChangeOutcome, { kind: 'saved' }>;

type Send = (change: ItemChange) => Promise<MediaChange>;

export interface Changing {
  isRunning: boolean;
  /** Why the last try is not saved; null after a success or before the first one. */
  problem: Unsaved | null;
  /** Sends the change made on `item`. */
  run(item: MediaItem, send: Send): Promise<void>;
  /** Sends the very same request again. */
  again(): Promise<void>;
  clear(): void;
}

export function useChange(core: CoreClient, site: string, onSaved: (item: MediaItem | null) => void): Changing {
  const [isRunning, setIsRunning] = useState(false);
  const [problem, setProblem] = useState<Unsaved | null>(null);
  const last = useRef<{ change: ItemChange; send: Send } | null>(null);

  async function deliver() {
    if (last.current === null) return;
    const { change, send } = last.current;
    setIsRunning(true);
    const outcome = await runChange({
      send: () => send(change),
      ask: () => core.mediaRequest(site, change.request),
      read: () => core.mediaItem(site, change.item),
    });
    setIsRunning(false);
    setProblem(outcome.kind === 'saved' ? null : outcome);
    if (outcome.kind === 'saved') onSaved(outcome.item);
  }

  return {
    isRunning,
    problem,
    again: deliver,
    clear: () => setProblem(null),
    run: (item, send) => {
      last.current = { change: { site, request: newRequestId(), item: `~${item.id}`, rev: item.rev }, send };
      return deliver();
    },
  };
}

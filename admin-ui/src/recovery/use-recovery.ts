// The recovery of a site, shared by every place that shows it: one per site, so two buttons never send twice
// and a result stands where it was asked for (run.ts).
import { useEffect, useId, useSyncExternalStore } from 'react';

import type { AdminApi } from '../api/client';
import { CoreClient } from '../api/core';
import { useApp } from '../app-context';
import { type Recovery, type RecoveryPorts, type RecoveryState, type SentRecovery, createRecovery } from './run';
import { type RecoveryTarget, keyOf } from './target';

const bySite = new WeakMap<AdminApi, Map<string, Recovery>>();

const isText = (value: unknown): boolean => typeof value === 'string';

/** Whether this dashboard wrote it: another version may have kept something else under the same name. */
function isSent(value: unknown): value is SentRecovery {
  const { since, target } = (value ?? {}) as { since?: unknown; target?: Record<string, unknown> };
  if (typeof since !== 'number' || !target) return false;
  if (target.kind === 'cache') return isText(target.release) && typeof target.generation === 'number';
  if (target.kind === 'commit') return isText(target.id) && (target.operation === null || isText(target.operation));
  return target.kind === 'operation' && isText(target.id);
}

/** The request this tab sent, for a reload; without storage a reload forgets it. */
function keepOf(siteId: string): RecoveryPorts['keep'] {
  const name = `foliwake:recovery:${siteId}`;
  const quiet = <T>(use: () => T): T | null => {
    try {
      return use();
    } catch {
      return null;
    }
  };
  const read = (): SentRecovery | null => {
    const kept = quiet(() => JSON.parse(window.sessionStorage.getItem(name) ?? 'null') as unknown);
    return isSent(kept) ? kept : null;
  };
  return {
    read,
    write: (sent) => void quiet(() => window.sessionStorage.setItem(name, JSON.stringify(sent))),
    clear: () => void quiet(() => window.sessionStorage.removeItem(name)),
  };
}

function portsOf(api: AdminApi, siteId: string): RecoveryPorts {
  const core = new CoreClient(api);
  return {
    recover: (waitMs, liveWrites) => core.recover(siteId, waitMs, liveWrites),
    status: () => core.engineStatus(siteId),
    operation: (id) => core.operation(siteId, id),
    live: async () => {
      const view = await api.release(siteId);
      if (!view.available) throw new Error(view.reason);
      return view.live;
    },
    keep: keepOf(siteId),
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
  };
}

function recoveryOf(api: AdminApi, siteId: string): Recovery {
  const sites = bySite.get(api) ?? new Map<string, Recovery>();
  bySite.set(api, sites);
  const known = sites.get(siteId);
  if (known) return known;
  const made = createRecovery(portsOf(api, siteId));
  sites.set(siteId, made);
  return made;
}

/** The recovery of the site as it stands, followed; after a reload it goes on with what this tab sent. */
function useSiteRecovery(siteId: string): { recovery: Recovery; state: RecoveryState } {
  const recovery = recoveryOf(useApp().api, siteId);
  const state = useSyncExternalStore(recovery.subscribe, recovery.state);
  useEffect(() => void recovery.resume(), [recovery]);
  return { recovery, state };
}

export interface RecoveryView {
  /** The state, when it is about this target. */
  mine: RecoveryState;
  /** It was asked for in this very place: the question and the focus belong here. */
  isHere: boolean;
  /** Another target of the site is being finished now. */
  othersRun: boolean;
  recovery: Recovery;
  start: () => void;
}

const READY: RecoveryState = { step: 'ready' };

export function useRecovery(siteId: string, target: RecoveryTarget): RecoveryView {
  const { recovery, state } = useSiteRecovery(siteId);
  const place = useId();
  const key = keyOf(target);
  // The key names the target; the object is made anew on every render.
  useEffect(() => recovery.mount(place, target), [recovery, place, key]);
  const isMine = state.step !== 'ready' && keyOf(state.target) === key;
  return {
    mine: isMine ? state : READY,
    isHere: isMine && state.place === place,
    othersRun: !isMine && state.step !== 'ready' && state.step !== 'ended',
    recovery,
    start: () => void recovery.start(target, place),
  };
}

/**
 * The key of the target that is being finished or whose result is shown, for a list that keeps this in its row
 * although the row itself says it ended.
 */
export function useShownRecovery(siteId: string): string | null {
  const { state } = useSiteRecovery(siteId);
  return state.step === 'ready' ? null : keyOf(state.target);
}

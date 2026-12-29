// The recovery of a site, shared by every place that shows it: one per site, so two buttons never send twice
// and a result stands where it was asked for. A result is forgotten when no place shows its target any more.
import { useEffect, useSyncExternalStore } from 'react';

import type { AdminApi } from '../api/client';
import { CoreClient } from '../api/core';
import { useApp } from '../app-context';
import { type Recovery, type RecoveryPorts, type RecoveryState, type SentRecovery, createRecovery } from './run';
import { type RecoveryTarget, keyOf } from './target';

interface SiteRecovery {
  recovery: Recovery;
  /** Mounted places by target. */
  readers: Map<string, number>;
}

const bySite = new WeakMap<AdminApi, Map<string, SiteRecovery>>();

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
  return {
    read: () => quiet(() => JSON.parse(window.sessionStorage.getItem(name) ?? 'null') as SentRecovery | null),
    write: (sent) => void quiet(() => window.sessionStorage.setItem(name, JSON.stringify(sent))),
    clear: () => void quiet(() => window.sessionStorage.removeItem(name)),
  };
}

function portsOf(api: AdminApi, siteId: string): RecoveryPorts {
  const core = new CoreClient(api);
  return {
    recover: (waitMs) => core.recover(siteId, waitMs),
    status: () => core.engineStatus(siteId),
    operation: (id) => core.operation(siteId, id),
    cacheWaits: async () => {
      const view = await api.release(siteId);
      if (!view.available) throw new Error(view.reason);
      const state = view.live?.delivery?.state;
      return state === 'pending' || state === 'unknown';
    },
    keep: keepOf(siteId),
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
  };
}

function recoveryOf(api: AdminApi, siteId: string): SiteRecovery {
  const sites = bySite.get(api) ?? new Map<string, SiteRecovery>();
  bySite.set(api, sites);
  const known = sites.get(siteId);
  if (known) return known;
  const made = { recovery: createRecovery(portsOf(api, siteId)), readers: new Map<string, number>() };
  sites.set(siteId, made);
  return made;
}

/** Counts a mounted place. A place that replaces another in the same render keeps the result. */
function hold({ recovery, readers }: SiteRecovery, key: string): () => void {
  readers.set(key, (readers.get(key) ?? 0) + 1);
  return () => {
    readers.set(key, (readers.get(key) ?? 1) - 1);
    window.setTimeout(() => {
      const state = recovery.state();
      if (state.step === 'ended' && !readers.get(keyOf(state.target))) recovery.forget();
    });
  };
}

export interface RecoveryView {
  /** The state, when it is about this target. */
  mine: RecoveryState;
  /** Another target of the site is being finished now. */
  othersRun: boolean;
  recovery: Recovery;
}

const READY: RecoveryState = { step: 'ready' };

export function useRecovery(siteId: string, target: RecoveryTarget): RecoveryView {
  const { api } = useApp();
  const site = recoveryOf(api, siteId);
  const { recovery } = site;
  const key = keyOf(target);
  const state = useSyncExternalStore(recovery.subscribe, recovery.state);
  useEffect(() => hold(site, key), [site, key]);
  useEffect(() => void recovery.resume(), [recovery]);
  const isMine = state.step !== 'ready' && keyOf(state.target) === key;
  const othersRun = !isMine && state.step !== 'ready' && state.step !== 'ended';
  return { mine: isMine ? state : READY, othersRun, recovery };
}

/**
 * The key of the target that is being finished or whose result is shown, for a list that keeps this in its row
 * although the row itself says it ended.
 */
export function useShownRecovery(siteId: string): string | null {
  const { recovery } = recoveryOf(useApp().api, siteId);
  const state = useSyncExternalStore(recovery.subscribe, recovery.state);
  useEffect(() => void recovery.resume(), [recovery]);
  return state.step === 'ready' ? null : keyOf(state.target);
}

// Deploy-session capability grants (code-deploy speed work, step C; design reviewed 2026-11-12).
//
// One code deploy opens several publishers in turn (code prepare, rebuild, review, release). Inside
// withCapabilitySession() the first successful probe of a store configuration is a GRANT for the
// rest of that session: later opens of the same configuration (storeIdentity) reuse it, also after
// the process cache's TTL (./capability-cache.ts) has run out.
//
// Bounds:
// - Session only: the grant lives in the session's async context. Work outside the session (a
//   later manual release, an independent recovery, another request of a long-lived server) never
//   sees it and follows the process cache's rules.
// - Hard lifetime (DEFAULT_SESSION_LIFETIME_MS, at most MAX_SESSION_LIFETIME_MS): measured from the
//   session's start, never extended. After it, the session probes again like any caller.
// - Revoked on invalidation: invalidateStoreCapabilities() of a configuration removes its grant from
//   every running session, so the next open probes again.
// - Only successes are granted; nothing is persisted.
import { AsyncLocalStorage } from 'node:async_hooks';

import type { CapabilityReport } from './capabilities.js';

export const DEFAULT_SESSION_LIFETIME_MS = 30 * 60 * 1000;
export const MAX_SESSION_LIFETIME_MS = 2 * 60 * 60 * 1000;

interface Session {
  endsAt: number;
  now: () => number;
  grants: Map<string, CapabilityReport>;
}

const current = new AsyncLocalStorage<Session>();
const running = new Set<Session>();

/** Runs `fn` as a capability session; its grants end with it, or at its lifetime, whichever is first. */
export async function withCapabilitySession<T>(fn: () => Promise<T>, { lifetimeMs = DEFAULT_SESSION_LIFETIME_MS, now = Date.now }: { lifetimeMs?: number; now?: () => number } = {}): Promise<T> {
  const lifetime = Math.min(Math.max(0, lifetimeMs), MAX_SESSION_LIFETIME_MS);
  const session: Session = { endsAt: now() + lifetime, now, grants: new Map() };
  running.add(session);
  try {
    return await current.run(session, fn);
  } finally {
    running.delete(session);
    session.grants.clear();
  }
}

/** The running session's grant for configuration `key`, while the session lasts; null otherwise. */
export function sessionGrant(key: string): CapabilityReport | null {
  const session = current.getStore();
  if (!session || !running.has(session)) return null;
  if (session.now() >= session.endsAt) {
    session.grants.clear();
    return null;
  }
  return session.grants.get(key) ?? null;
}

/** Grants a successful probe of `key` to the running session (no session: nothing). */
export function grantInSession(key: string, report: CapabilityReport): void {
  const session = current.getStore();
  if (!session || !running.has(session) || !report.ok || session.now() >= session.endsAt) return;
  session.grants.set(key, { ...report, failures: [] });
}

/** Removes the grant of `key` from every running session. */
export function revokeInSessions(key: string): void {
  for (const session of running) {
    session.grants.delete(key);
  }
}

// Admin authentication: one login token per process start
// (or FOLIWAKE_ADMIN_TOKEN), exchanged for an in-memory cookie session with a
// CSRF token. Sessions expire after 12 h idle; a restart logs everyone out.
// The admin credential is separate from preview and purge tokens.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { ApiError } from './errors.js';

export const COOKIE = 'foliwake_admin';
export const CSRF_HEADER = 'x-foliwake-csrf';
export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
export const MIN_TOKEN_LENGTH = 32;

export const newToken = (): string => randomBytes(32).toString('base64url');

/** Constant-time comparison (hashing first makes the lengths equal). */
export function tokenMatches(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b) && given.length === expected.length;
}

export interface Session {
  csrf: string;
  lastSeen: number;
}

export class Sessions {
  readonly #sessions = new Map<string, Session>();
  readonly #idleMs: number;
  readonly #now: () => number;

  constructor({ idleMs = SESSION_IDLE_MS, now = Date.now }: { idleMs?: number; now?: () => number } = {}) {
    this.#idleMs = idleMs;
    this.#now = now;
  }

  create(): { id: string; session: Session } {
    const id = randomBytes(32).toString('base64url');
    const session = { csrf: randomBytes(32).toString('base64url'), lastSeen: this.#now() };
    this.#sessions.set(id, session);
    return { id, session };
  }

  /** The request's live session (refreshing its idle timer), or null. */
  of(req: IncomingMessage): { id: string; session: Session } | null {
    const match = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie ?? '');
    const id = match?.[1];
    if (!id) return null;
    const session = this.#sessions.get(id);
    if (!session) return null;
    if (this.#now() - session.lastSeen > this.#idleMs) {
      this.#sessions.delete(id);
      return null;
    }
    session.lastSeen = this.#now();
    return { id, session };
  }

  delete(id: string): void {
    this.#sessions.delete(id);
  }

  /** Website history (src/history/admin.ts): is `id` still a live session? Does not refresh its idle timer. */
  alive(id: string): boolean {
    const session = this.#sessions.get(id);
    return session !== undefined && this.#now() - session.lastSeen <= this.#idleMs;
  }
}

export const sessionCookie = (id: string): string => `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/`;
export const clearedCookie = (): string => `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;

/** §2 Host rule: the loopback names with the listener's own port, or the public origin's host when there is one. */
export function hostAllowed(host: string | undefined, port: number, publicOrigin?: string): boolean {
  if (publicOrigin !== undefined && host === new URL(publicOrigin).host) return true;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

/**
 * §2 same-origin rule for non-GET requests and core calls: `Origin` equal to the listener's
 * own origin (the allowed Host it was addressed by), or no `Origin` together
 * with `Sec-Fetch-Site: same-origin`.
 */
export function sameOrigin(req: IncomingMessage, publicOrigin?: string): boolean {
  const origin = req.headers.origin;
  // Behind an https public origin, a plain-http Origin of the same Host is another site's (a downgrade), not ours.
  if (origin !== undefined) return origin === publicOrigin || (!publicOrigin?.startsWith('https:') && origin === `http://${req.headers.host}`);
  return req.headers['sec-fetch-site'] === 'same-origin';
}

/**
 * A session's request that changes something or calls core: the session's CSRF header and this server's own
 * origin, or a 403. Core's queries too: some reach an upstream with the site's credentials, and a cross-site
 * link or a same-site page (a live or preview host) would otherwise make the signed-in browser send one.
 */
export function refuseForeignRequest(req: IncomingMessage, csrf: string, publicOrigin?: string): void {
  if (req.headers[CSRF_HEADER] !== csrf) throw new ApiError(403, 'CSRF', 'Missing or invalid CSRF token.');
  if (sameOrigin(req, publicOrigin)) return;
  throw new ApiError(403, 'ORIGIN_REJECTED', 'Cross-origin requests are refused.');
}

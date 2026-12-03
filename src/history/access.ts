// History access (design note §3). History is opened only from the admin
// dashboard: an authenticated admin request obtains a single-use grant (256
// bits, 60 s) bound to (site, release, admin session, display time zone); the
// history host redeems it for a host-only cookie session. Every history
// request — HTML and assets — needs a session for exactly the host's site and
// release whose admin session is still alive (logout or expiry of the admin
// session revokes it). Everything is in memory: a restart signs everyone out,
// as for the admin.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { cookieValues, hostCookieName } from '../shared/cookies.js';

export const HISTORY_COOKIE = 'foliwake_history';
export const GRANT_TTL_MS = 60_000;
export const HISTORY_IDLE_MS = 12 * 60 * 60 * 1000;

export interface HistoryGrantInput {
  site: string;
  release: string;
  /** The admin session that asked (its cookie value; never sent anywhere). */
  adminSession: string;
  /** IANA time zone the banner uses (validated; UTC when absent or unknown). */
  timeZone?: string | null;
  /** Page path to open first (root-relative). */
  path?: string;
}

export interface HistorySession {
  site: string;
  release: string;
  adminSession: string;
  timeZone: string;
  lastSeen: number;
}

interface Grant extends Omit<HistorySession, 'lastSeen'> {
  path: string;
  expires: number;
}

/** A valid IANA time zone name, else 'UTC'. */
export function validTimeZone(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > 64) return 'UTC';
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

const PAGE_PATH = /^\/[A-Za-z0-9\-._~/]*$/;

/** A page path a grant may open (root-relative, unreserved characters only, not protocol-relative). */
export const openablePath = (value: unknown): value is string => typeof value === 'string' && PAGE_PATH.test(value) && !value.startsWith('//');

export class HistoryAccess {
  readonly #grants = new Map<string, Grant>();
  readonly #sessions = new Map<string, HistorySession>();
  readonly #adminAlive: (adminSession: string) => boolean | Promise<boolean>;
  readonly #now: () => number;
  readonly #idleMs: number;
  readonly #cookieName: string;

  /** `secure`: served over https, where the session cookie is a `__Host-` one (historyCookie). */
  constructor({ adminAlive, now = Date.now, idleMs = HISTORY_IDLE_MS, secure = false }: { adminAlive: (adminSession: string) => boolean | Promise<boolean>; now?: () => number; idleMs?: number; secure?: boolean }) {
    this.#cookieName = hostCookieName(HISTORY_COOKIE, secure);
    this.#adminAlive = adminAlive;
    this.#now = now;
    this.#idleMs = idleMs;
  }

  /** A single-use grant token (the caller has checked the admin session and that the release is published history). */
  issue({ site, release, adminSession, timeZone = null, path = '/' }: HistoryGrantInput): string {
    this.#sweep();
    const token = randomBytes(32).toString('base64url');
    this.#grants.set(token, {
      site,
      release,
      adminSession,
      timeZone: validTimeZone(timeZone),
      path: openablePath(path) ? path : '/',
      expires: this.#now() + GRANT_TTL_MS,
    });
    return token;
  }

  /**
   * Redeems a grant on the history host of (site, release): a new session ID
   * and the path to open, or null (unknown, used, expired, other host, admin
   * session gone). The grant is consumed in every case where it was found.
   */
  async redeem(token: unknown, site: string, release: string): Promise<{ id: string; path: string } | null> {
    if (typeof token !== 'string' || token.length > 100) return null;
    const grant = this.#grants.get(token);
    if (!grant) return null;
    this.#grants.delete(token);
    if (grant.expires < this.#now() || grant.site !== site || grant.release !== release || !(await this.#adminAlive(grant.adminSession))) return null;
    const id = randomBytes(32).toString('base64url');
    this.#sessions.set(id, { site, release, adminSession: grant.adminSession, timeZone: grant.timeZone, lastSeen: this.#now() });
    return { id, path: grant.path };
  }

  /** The request's history session for exactly this (site, release), or null. */
  async check(req: IncomingMessage, site: string, release: string): Promise<HistorySession | null> {
    // Every cookie of the name: one planted by a sibling host must not hide the real one.
    for (const id of cookieValues(req.headers.cookie, this.#cookieName)) {
      const session = await this.#sessionFor(id, site, release);
      if (session) return session;
    }
    return null;
  }

  async #sessionFor(id: string, site: string, release: string): Promise<HistorySession | null> {
    const session = this.#sessions.get(id);
    if (!session) return null;
    if (this.#now() - session.lastSeen > this.#idleMs || !(await this.#adminAlive(session.adminSession))) {
      this.#sessions.delete(id);
      return null;
    }
    if (session.site !== site || session.release !== release) return null;
    session.lastSeen = this.#now();
    return session;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [token, grant] of this.#grants) if (grant.expires < now) this.#grants.delete(token);
  }
}

/**
 * Host-only session cookie (no Domain: it never reaches another release, live, preview or the admin);
 * on https a `__Host-` one, which no sibling host can set.
 */
export function historyCookie(id: string, { secure = false }: { secure?: boolean } = {}): string {
  return `${hostCookieName(HISTORY_COOKIE, secure)}=${id}; HttpOnly; SameSite=Lax; Path=/${secure ? '; Secure' : ''}`;
}

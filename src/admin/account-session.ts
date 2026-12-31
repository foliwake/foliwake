// The dashboard's sign-in on accounts:
// the server's authentication adapter says who the browser is, our accounts
// which account and grant. Replaces the per-start login token.
//
// Any account with a grant signs in; the installation's own routes (settings,
// shared addresses, adding sites, history) still need installation authority,
// and the organisation screens call core with the account's grant.
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { AccountsError } from '../accounts/accounts.js';
import { ApiError } from './errors.js';
import { BodyTooLarge, sendResponse, toRequest } from '../auth/node-bridge.js';
import type { ServerAuth } from '../auth/server-auth.js';
import type { Grant } from '../core/index.js';
import { clientKeyFor } from '../http/wire.js';
import { engineIdentity } from '../shared/engine-identity.js';

export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;

export interface AdminSession {
  /** Stable for one browser session; never the cookie itself. */
  id: string;
  /** Sent back in the CSRF header: derived from the HttpOnly session cookie, so another site cannot know it. */
  csrf: string;
  email: string;
  grant: Grant;
}

export type SessionAnswer = { kind: 'signed-in'; session: AdminSession } | { kind: 'signed-out' } | { kind: 'refused'; message: string };

/** `GET /api/session`: who is signed in, and which engine they use; or where to sign in. */
export function sessionView(answer: SessionAnswer, signInUrl: () => string): object {
  if (answer.kind !== 'signed-in') {
    const refusal = answer.kind === 'refused' ? { error: answer.message } : {};
    return { authenticated: false, signIn: signInUrl(), ...refusal };
  }
  const { csrf, email, grant } = answer.session;
  const engine = engineIdentity().version;
  return { authenticated: true, csrf, email, installation: grant.installation, engine };
}

const SESSION_COOKIE = /(?:^|;\s*)((__Host-)?better-auth\.session_token=([^;]+))/g;
/**
 * The adapter's session cookie in a Cookie header: `pair` is `name=value`, nothing else of the header.
 * The `__Host-` one (https) before a plain one, which a sibling host may have planted.
 */
const sessionCookieIn = (header: string): { pair: string; value: string } | null => {
  const matches = [...header.matchAll(SESSION_COOKIE)];
  const match = matches.find((each) => each[2]) ?? matches[0];
  return match ? { pair: match[1], value: match[3] } : null;
};
const sessionCookieOf = (req: IncomingMessage): string | null => sessionCookieIn(req.headers.cookie ?? '')?.value ?? null;
const digest = (purpose: string, value: string) => createHash('sha256').update(`${purpose}\0${value}`).digest('base64url');

const warnOperator = (message: string) => console.error(`foliwake admin: ${message}`);

export interface AdminAccountsOptions {
  /** The server's auth, or null while the admin is still starting (requests then get 503). */
  auth: () => ServerAuth | null;
  publicOrigin: () => string;
  /** Behind a gateway: sign-in limits key by the last X-Forwarded-For entry. */
  trustProxy?: boolean;
  /** The address sign-in limits key by; default from `trustProxy`, warning once about an untrusted proxy. */
  clientKey?: (req: IncomingMessage) => string;
  now?: () => number;
}

export function adminAccounts({ auth: authOf, publicOrigin: originOf, trustProxy = false, clientKey = clientKeyFor(trustProxy, warnOperator), now = Date.now }: AdminAccountsOptions) {
  // The session cookie (that one cookie, not the browser's whole Cookie header) of each dashboard
  // session id, so that the history listener can check the session itself, not a memory of it.
  // In this process only; dropped on sign-out, when a check rejects it, and when unseen for 12 h.
  const cookies = new Map<string, { pair: string; seen: number }>();
  let swept = now();
  const sweep = () => {
    swept = now();
    for (const [id, entry] of cookies) if (swept - entry.seen > SESSION_IDLE_MS) cookies.delete(id);
  };

  function ready(): ServerAuth {
    const auth = authOf();
    if (!auth) throw new ApiError(503, 'STARTING', 'The admin is still starting; try again in a moment.');
    return auth;
  }

  /** Who a session cookie is, checked now: signed in, an account, enabled, with installation authority. */
  async function check(cookie: string, headers: Headers): Promise<SessionAnswer> {
    const auth = ready();
    const identity = await auth.adapter.identify(new Request(new URL('/', originOf()), { headers }));
    if (!identity) return { kind: 'signed-out' };
    let grant: Grant | null;
    let email: string;
    try {
      const account = auth.accounts.accountFor(identity);
      grant = auth.accounts.grantOf(account.id);
      email = account.email;
    } catch (error) {
      if (error instanceof AccountsError) return { kind: 'refused', message: error.message };
      throw error;
    }
    if (!grant) return { kind: 'refused', message: 'This account is disabled.' };
    // Organisation screens follow the grant; the installation's own need installation authority.
    if (!grant.installation && grant.memberships.length === 0) return { kind: 'refused', message: 'This account belongs to no organisation on this server. Ask an admin of your organisation for an invitation.' };
    return { kind: 'signed-in', session: { id: digest('admin-session', cookie), csrf: digest('admin-csrf', cookie), email, grant } };
  }

  async function session(req: IncomingMessage): Promise<SessionAnswer> {
    ready();
    const cookie = sessionCookieOf(req);
    if (!cookie) return { kind: 'signed-out' };
    const answer = await check(cookie, (await toRequest(req, originOf(), { withBody: false })).headers);
    if (answer.kind === 'signed-in') {
      if (now() - swept > 60_000) sweep();
      cookies.set(answer.session.id, { pair: sessionCookieIn(req.headers.cookie ?? '')!.pair, seen: now() });
    }
    return answer;
  }

  return {
    session,
    /** The adapter's own pages and callbacks (`/auth/*`); false for any other path. */
    async handleAuthRoute(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
      if (pathname !== '/auth' && !pathname.startsWith('/auth/')) return false;
      const auth = authOf();
      if (!auth) {
        res.statusCode = 503;
        res.end('The admin is still starting; try again in a moment.');
        return true;
      }
      let request: Request;
      try {
        request = await toRequest(req, originOf(), { withBody: true });
      } catch (error) {
        if (!(error instanceof BodyTooLarge)) throw error;
        res.statusCode = 413;
        res.end('The request body is too large.');
        return true;
      }
      const response = await auth.adapter.handle(request, clientKey(req));
      if (!response) return false;
      await sendResponse(res, response);
      return true;
    },
    /**
     * Ends the browser session at the adapter and answers 204, passing on its cookie-clearing headers.
     * When the adapter did not end it, the dashboard says so (and the session stays usable).
     */
    async signOut(req: IncomingMessage, res: ServerResponse, current: AdminSession): Promise<void> {
      const auth = ready();
      const headers = new Headers({ origin: originOf(), 'content-type': 'application/json', cookie: req.headers.cookie ?? '' });
      const response = await auth.adapter.handle(new Request(new URL('/auth/api/sign-out', originOf()), { method: 'POST', headers, body: '{}' }), clientKey(req));
      if (!response?.ok) throw new ApiError(502, 'SIGN_OUT_FAILED', 'Signing out did not complete; you are still signed in. Try again.');
      cookies.delete(current.id);
      for (const cookie of response.headers.getSetCookie()) res.appendHeader('Set-Cookie', cookie);
      res.statusCode = 204;
      res.end();
    },
    /**
     * Whether a dashboard session may still open website history, checked now (for each history
     * request and link): signed in, enabled, with installation authority.
     */
    async alive(id: string): Promise<boolean> {
      const entry = cookies.get(id);
      if (!entry) return false;
      if (now() - entry.seen > SESSION_IDLE_MS) {
        cookies.delete(id);
        return false;
      }
      if (!authOf()) return false;
      const answer = await check(sessionCookieIn(entry.pair)!.value, new Headers({ cookie: entry.pair }));
      if (answer.kind !== 'signed-in') cookies.delete(id);
      return answer.kind === 'signed-in' && answer.session.grant.installation;
    },
    /** How many dashboard sessions this process tracks for history (for tests and monitoring). */
    tracked: () => cookies.size,
    signInUrl: (returnTo: string) => ready().adapter.signInUrl(returnTo),
  };
}

export type AdminAccounts = ReturnType<typeof adminAccounts>;

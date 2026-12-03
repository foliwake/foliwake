// Preview access in a browser for signed-in accounts, on top of the preview's own protection
// (HTTP Basic `preview:<token>`, which still works for scripts and the CLI).
//
// A preview host lives on another host name than the dashboard, so the dashboard's session cookie
// is not sent there. The hand-over:
//   1. a browser GET on a preview host without credentials → 302 to
//      <public origin>/_foliwake/preview?to=<that URL>;
//   2. there the address must be a preview origin of this server (its scheme and public port, a host
//      the preview listener routes to a site, by the listener's own rules) and the account is checked
//      (signed in, access to that site's organisation; signed out → the sign-in page, which returns
//      here); the browser is sent back with a ticket (60 s, one use, bound to that exact origin):
//      <preview origin>/_foliwake/preview?ticket=…&to=<path>;
//   3. the preview host turns the ticket into a host-only cookie (HttpOnly, SameSite=Lax, 12 h; __Host- on https)
//      and redirects to the page. Requests with the cookie get that site's preview credential added.
// The ticket and the cookie name the account (`a`): an author's view (author-view.ts) needs to know who
// asks, and checks that account's access again on every request.
// Tickets and cookies are signed for one purpose each: a ticket is never accepted as a cookie.
// Behind an outer proxy with its own HTTP Basic sign-in (a team's gate in front of the server), the browser
// sends that credential too: the cookie wins over it, and without the cookie a browser still goes through the
// hand-over. So a new site's preview needs no per-site credential injection in the proxy.
// Tickets and cookies are signed with a key of this process: after a restart a browser is simply
// sent through steps 1–3 again. Revoking an account ends its new hand-overs; a cookie lasts ≤ 12 h.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { AccountsError } from '../../accounts/accounts.js';
import type { ServerAuth } from '../../auth/server-auth.js';
import { toRequest } from '../../auth/node-bridge.js';
import { mayAccess } from '../../core/grants.js';
import type { PreviewSite } from './origins.js';
import { type PreviewSigner, createPreviewSigner } from './preview-signing.js';
import { cookieValues, hostCookieName } from '../../shared/cookies.js';
import { PREVIEW_ACCESS_PATH, hostNameOf } from './routes.js';

export const PREVIEW_COOKIE = 'foliwake_preview';
const PREVIEW_USER = 'preview';
const TICKET_MS = 60_000;
const COOKIE_MS = 12 * 60 * 60 * 1000;

export interface PreviewGateOptions {
  auth: () => ServerAuth;
  publicOrigin: string;
  previewDomain: string;
  scheme: 'http' | 'https';
  /** The site a preview Host header (with its port) is routed to, by the preview listener's rules. */
  previewSite: (hostHeader: string | undefined) => Promise<PreviewSite | null>;
  now?: () => number;
}

export interface PreviewGate {
  /** Admin host, PREVIEW_ACCESS_PATH: check the account and send the browser to its preview with a ticket. */
  access(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Preview host, PREVIEW_ACCESS_PATH: the ticket becomes the cookie. */
  enter(req: IncomingMessage, res: ServerResponse): void;
  /** Preview host, any other path: true when the request goes on to the origin (credential added if the cookie is valid). */
  pass(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Preview host: the account a valid cookie of this origin names; null without one. */
  accountOf(req: IncomingMessage): string | null;
  /** Preview host: send the browser through the hand-over, back to this address. */
  handOver(req: IncomingMessage, res: ServerResponse): void;
}

function redirect(res: ServerResponse, location: string, cookie?: string): void {
  res.statusCode = 302;
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  if (cookie) res.setHeader('Set-Cookie', cookie);
  res.end();
}

function refuse(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(`${text}\n`);
}

/**
 * A credential meant for the preview: a branch grant (Bearer) or Basic with the user `preview` (the origin
 * accepts no other user). Any other Basic is an outer proxy's (its own sign-in), not the preview's.
 */
function previewCredential(header: string | undefined): boolean {
  if (!header) return false;
  if (!header.startsWith('Basic ')) return true;
  return Buffer.from(header.slice(6).trim(), 'base64').toString('utf8').startsWith(`${PREVIEW_USER}:`);
}


/** The claims of a valid preview cookie for `origin`, trying every cookie of the name (shared/cookies.ts). */
function validCookie(header: string | undefined, name: string, origin: string, verify: PreviewSigner['verify']) {
  for (const value of cookieValues(header, name)) {
    const claims = verify(value, 'cookie');
    if (claims && claims.o === origin) return claims;
  }
  return null;
}

export function createPreviewGate({ auth, publicOrigin, previewDomain, scheme, previewSite, now = Date.now }: PreviewGateOptions): PreviewGate {
  const used = new Map<string, number>(); // ticket nonces already spent, until they expire
  const { sign, verify } = createPreviewSigner(now);
  const isPreviewHost = (host: string) => host.endsWith(`.${previewDomain}`);
  const publicPort = new URL(publicOrigin).port; // '' for the scheme's default port
  /** The origin a request on a preview host was made to, lowercase (`http://a.preview.example:8080`). */
  const originOfRequest = (req: IncomingMessage) => `${scheme}://${String(req.headers.host ?? '').toLowerCase()}`;
  const accessUrl = (to: string) => `${publicOrigin}${PREVIEW_ACCESS_PATH}?to=${encodeURIComponent(to)}`;
  const cookieName = hostCookieName(PREVIEW_COOKIE, scheme === 'https');
  const claimsOf = (req: IncomingMessage) => validCookie(req.headers.cookie, cookieName, originOfRequest(req), verify);

  return {
    async access(req, res) {
      const url = new URL(req.url ?? '/', publicOrigin);
      let to: URL;
      try {
        to = new URL(url.searchParams.get('to') ?? '');
      } catch {
        return refuse(res, 400, 'No preview address was given.');
      }
      // Only this server's preview origins: its scheme and public port, a host its preview listener routes.
      const site = to.protocol === `${scheme}:` && to.port === publicPort && !to.username && !to.password && isPreviewHost(to.hostname) ? await previewSite(to.host) : null;
      if (!site) return refuse(res, 404, 'There is no preview at this address.');
      const server = auth();
      const identity = await server.adapter.identify(await toRequest(req, publicOrigin, { withBody: false }));
      if (!identity) return redirect(res, `${publicOrigin}${server.adapter.signInUrl(`${url.pathname}${url.search}`)}`);
      let allowed = false;
      let account = '';
      try {
        account = server.accounts.accountFor(identity).id;
        const grant = server.accounts.grantOf(account);
        allowed = grant !== null && mayAccess(grant, { id: site.id, org: site.org });
      } catch (error) {
        if (!(error instanceof AccountsError)) throw error;
      }
      if (!allowed) return refuse(res, 403, `This account has no access to the site ${site.id}. Ask an admin of its organisation.`);
      const ticket = sign({ p: 'ticket', o: to.origin, a: account, e: now() + TICKET_MS, n: randomBytes(12).toString('base64url') });
      redirect(res, `${to.origin}${PREVIEW_ACCESS_PATH}?ticket=${encodeURIComponent(ticket)}&to=${encodeURIComponent(`${to.pathname}${to.search}`)}`);
    },

    enter(req, res) {
      const url = new URL(req.url ?? '/', 'http://preview.invalid');
      const claims = verify(url.searchParams.get('ticket'), 'ticket');
      const nonce = typeof claims?.n === 'string' ? claims.n : null;
      if (!claims || !hostNameOf(req.headers.host) || claims.o !== originOfRequest(req) || !nonce || used.has(nonce)) return refuse(res, 403, 'This preview link has expired or was already used. Open the preview again.');
      for (const [spent, until] of used) if (until <= now()) used.delete(spent);
      used.set(nonce, claims.e as number);
      const path = url.searchParams.get('to') ?? '/';
      const safe = path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/\\') ? path : '/';
      const secure = scheme === 'https' ? '; Secure' : '';
      redirect(res, safe, `${cookieName}=${sign({ p: 'cookie', o: originOfRequest(req), a: claims.a, e: now() + COOKIE_MS })}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MS / 1000}${secure}`);
    },

    async pass(req, res) {
      const site = hostNameOf(req.headers.host) ? await previewSite(req.headers.host) : null;
      if (!site?.previewToken) return true; // unknown host or an unprotected preview: the origin answers
      // The cookie first: it replaces an outer proxy's own Basic credential, which the origin would refuse.
      if (claimsOf(req)) {
        req.headers.authorization = `Basic ${Buffer.from(`preview:${site.previewToken}`).toString('base64')}`;
        return true;
      }
      // The preview token or a branch grant: the origin decides.
      if (previewCredential(req.headers.authorization)) return true;
      const browser = (req.method === 'GET' || req.method === 'HEAD') && String(req.headers.accept ?? '').includes('text/html');
      if (!browser) return true; // the origin asks for credentials (401)
      redirect(res, accessUrl(`${scheme}://${req.headers.host}${req.url ?? '/'}`));
      return false;
    },

    accountOf(req) {
      const claims = claimsOf(req);
      return claims && typeof claims.a === 'string' && claims.a !== '' ? claims.a : null;
    },

    handOver(req, res) {
      redirect(res, accessUrl(`${scheme}://${req.headers.host}${req.url ?? '/'}`));
    },
  };
}

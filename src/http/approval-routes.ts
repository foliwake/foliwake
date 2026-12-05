// `/device`: where a person approves a sign-in started by the CLI. Who they are
// comes from the server's authentication adapter; which account that is, from
// our accounts (never from the client or the provider). Every form post needs
// the same origin and a CSRF value equal to this page's own cookie.
//
// The person types the code their own terminal shows (a same-origin form post); only then does the page
// show the request and Approve. A code in a link is never enough: whoever started a sign-in can send a link.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { type Accounts, AccountsError } from '../accounts/accounts.js';
import type { Account } from '../accounts/store.js';
import type { AuthenticationAdapter } from '../auth/adapter.js';
import { RateLimit } from '../shared/rate-limit.js';
import { approvePage, donePage, enterCodePage, refusedPage } from './approval-page.js';
import type { DeviceFlow } from './device-flow.js';
import { toRequest } from '../auth/node-bridge.js';
import { HttpRefusal, readForm, sendHtml } from './wire.js';
import { cookieValues, hostCookieName } from '../shared/cookies.js';

const CSRF_COOKIE = 'foliwake_device_csrf';
const CSRF_VALUE = /^[A-Za-z0-9_-]{43}$/;
const POST_PAGES: ReadonlySet<string> = new Set(['/device', '/device/approve', '/device/deny']);

export interface ApprovalRoutesOptions {
  flow: DeviceFlow;
  adapter: AuthenticationAdapter;
  accounts: Accounts;
  publicOrigin: string;
  clientKey: (req: IncomingMessage) => string;
}

/** A form post that passed the checks: who posted it, its fields and the page's CSRF value. */
interface Posted {
  account: Account;
  form: URLSearchParams;
  csrf: string;
}

/**
 * This page's CSRF value from its cookie. On https only the `__Host-` cookie, which no sibling host can
 * set; on plain http (local use) the first well-formed one (shared/cookies.ts).
 */
const csrfCookieOf = (req: IncomingMessage, name: string): string | undefined =>
  cookieValues(req.headers.cookie, name).find((value) => CSRF_VALUE.test(value));

const typedCode = (form: URLSearchParams): string => (form.get('code') ?? '').slice(0, 32);

function redirect(res: ServerResponse, location: string): void {
  res.statusCode = 303;
  res.setHeader('Location', location);
  res.end();
}

class ApprovalPages {
  readonly #wrongCodes = new RateLimit(10, 10 * 60_000);
  readonly #secure: string;
  readonly #csrfCookie: string;

  constructor(private readonly options: ApprovalRoutesOptions) {
    const https = options.publicOrigin.startsWith('https:');
    this.#secure = https ? '; Secure' : '';
    this.#csrfCookie = hostCookieName(CSRF_COOKIE, https);
  }

  async handle(req: IncomingMessage, res: ServerResponse, pathname: string, search: URLSearchParams): Promise<boolean> {
    if (pathname !== '/device' && !pathname.startsWith('/device/')) return false;
    if (pathname === '/device' && req.method === 'GET') {
      await this.showEntry(req, res, search);
      return true;
    }
    if (!POST_PAGES.has(pathname)) throw new HttpRefusal(404, 'NOT_FOUND', 'There is no such page.');
    if (req.method !== 'POST')
      throw new HttpRefusal(405, 'METHOD_NOT_ALLOWED', pathname === '/device' ? 'Use GET or POST.' : 'Use POST.');
    const posted = await this.readPost(req, res);
    if (!posted) return true;
    // One limit for looking a code up and for deciding on one: a direct POST must not be a way to guess codes.
    if (this.#wrongCodes.blocked(this.options.clientKey(req))) {
      sendHtml(res, 429, enterCodePage({ csrf: posted.csrf, error: 'Too many wrong codes; wait ten minutes.' }));
      return true;
    }
    if (pathname === '/device') this.review(req, res, posted);
    else this.decide(req, res, pathname === '/device/approve', posted);
    return true;
  }

  /** GET /device: the page where the person types the code. A code in the link is ignored, and so is it on sign-in. */
  private async showEntry(req: IncomingMessage, res: ServerResponse, search: URLSearchParams): Promise<void> {
    const account = await this.accountOf(req, res);
    if (account === 'refused') return;
    if (account === null) return redirect(res, this.options.adapter.signInUrl('/device'));
    sendHtml(res, 200, enterCodePage({ csrf: this.csrfOf(req, res), fromLink: search.has('code') }));
  }

  /** POST /device: the typed code; the request it names, with what the server saw of it, and Approve. */
  private review(req: IncomingMessage, res: ServerResponse, { account, form, csrf }: Posted): void {
    const request = this.options.flow.pending(typedCode(form));
    if (!request) {
      this.#wrongCodes.hit(this.options.clientKey(req));
      const error =
        'This code is not waiting for approval: it is wrong, expired or already used. Start `foliwake login` again.';
      sendHtml(res, 404, enterCodePage({ csrf, error }));
      return;
    }
    const seen = { request, browserAddress: this.options.clientKey(req), now: Date.now() };
    sendHtml(
      res,
      200,
      approvePage({ csrf, ...seen, email: account.email, memberships: this.membershipsText(account) }),
    );
  }

  /** POST /device/approve or /device/deny: the decision on the code the approval page carries. */
  private decide(req: IncomingMessage, res: ServerResponse, approve: boolean, { account, form, csrf }: Posted): void {
    const { flow, accounts } = this.options;
    const code = typedCode(form);
    const request = flow.pending(code);
    if (!flow.decide(code, approve ? { approve: account.id } : { deny: true })) {
      this.#wrongCodes.hit(this.options.clientKey(req));
      sendHtml(res, 404, enterCodePage({ csrf, error: 'This code is no longer waiting for approval.' }));
      return;
    }
    const details = { computer: request?.host ?? null, address: request?.address ?? null };
    accounts.store.audit({ accountId: account.id, action: approve ? 'cli_key.approved' : 'cli_key.denied', details });
    sendHtml(res, 200, donePage(approve, request?.host));
  }

  /** A form post of these pages: same origin, this page's CSRF value, a signed-in account we accept. */
  private async readPost(req: IncomingMessage, res: ServerResponse): Promise<Posted | null> {
    if (!this.sameOrigin(req)) throw new HttpRefusal(403, 'ORIGIN_REJECTED', 'Cross-origin requests are refused.');
    const csrf = csrfCookieOf(req, this.#csrfCookie);
    const form = await readForm(req);
    if (!csrf || form.get('csrf') !== csrf)
      throw new HttpRefusal(403, 'CSRF', 'Missing or invalid form token; open the page again.');
    // Checked again at each step: signed in, an account we accept, not disabled.
    const account = await this.accountOf(req, res);
    if (account === 'refused') return null;
    if (account === null) throw new HttpRefusal(401, 'UNAUTHENTICATED', 'Sign in first; open the page again.');
    return { account, form, csrf };
  }

  // Same origin: the browser says where the form came from, or at least that it was this site.
  private sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin !== undefined) return origin === this.options.publicOrigin;
    return req.headers['sec-fetch-site'] === 'same-origin';
  }

  /** This page's CSRF value: the cookie's, or a new one set now. */
  private csrfOf(req: IncomingMessage, res: ServerResponse): string {
    const existing = csrfCookieOf(req, this.#csrfCookie);
    if (existing) return existing;
    const fresh = randomBytes(32).toString('base64url');
    // Path=/, as a `__Host-` cookie must have: it is HttpOnly and only these pages read it.
    res.setHeader('Set-Cookie', `${this.#csrfCookie}=${fresh}; HttpOnly; SameSite=Strict; Path=/${this.#secure}`);
    return fresh;
  }

  /** The account the browser is signed in as; null: not signed in. A refusal page for an identity we do not accept. */
  private async accountOf(req: IncomingMessage, res: ServerResponse): Promise<Account | null | 'refused'> {
    const { adapter, accounts, publicOrigin } = this.options;
    const identity = await adapter.identify(await toRequest(req, publicOrigin, { withBody: false }));
    if (!identity) return null;
    try {
      return accounts.accountFor(identity);
    } catch (error) {
      if (!(error instanceof AccountsError)) throw error;
      sendHtml(res, 403, refusedPage(error.message));
      return 'refused';
    }
  }

  private membershipsText(account: Account): string {
    const memberships = this.options.accounts.grantOf(account.id)?.memberships ?? [];
    const text = (m: (typeof memberships)[number]) =>
      `${m.org} (${m.role}${m.live ? ', live' : ''}${m.sites ? `: ${m.sites.join(', ')}` : ''})`;
    return memberships.map(text).join('; ') || 'no organisation';
  }
}

export function approvalRoutes(options: ApprovalRoutesOptions) {
  const pages = new ApprovalPages(options);
  return (req: IncomingMessage, res: ServerResponse, pathname: string, search: URLSearchParams): Promise<boolean> =>
    pages.handle(req, res, pathname, search);
}

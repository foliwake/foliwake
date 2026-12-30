// The built-in authentication adapter (Docker and self-hosted): Better Auth with
// its magic-link plugin only, on its own SQLite file. Better Auth owns sign-in
// tokens, cookies and sessions; it knows nothing of organisations or roles,
// which stay ours (src/accounts).
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';

import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { magicLink } from 'better-auth/plugins';

import { pageFontResponse } from '../shared/page-assets.js';
import { PLAIN_PAGE_CSP, plainPage } from '../shared/plain-page.js';
import { RateLimit } from '../shared/rate-limit.js';
import { useWal } from '../shared/sqlite-wal.js';
import type { AuthenticationAdapter, Identity } from './adapter.js';
import type { MailSender } from './mail.js';

export const BUILTIN_BASE_PATH = '/auth/api';
const SIGN_IN_PAGE = '/auth/sign-in';
const LINK_TTL_S = 15 * 60;
const CLIENT_HEADER = 'x-foliwake-client';
/**
 * The only Better Auth routes a browser may reach. Its own issuance route
 * (`sign-in/magic-link`) stays closed: links are issued only through our form, behind our limits.
 */
const OPEN_ROUTES: ReadonlySet<string> = new Set([`GET ${BUILTIN_BASE_PATH}/magic-link/verify`, `POST ${BUILTIN_BASE_PATH}/sign-out`]);
/** How long shutdown waits for mail still being sent. */
const MAIL_DRAIN_MS = 10_000;

export interface BuiltinOptions {
  /** Where browsers reach this server; the magic links point here. */
  publicOrigin: string;
  /** Its own database: users, sessions, sign-in tokens. */
  file: string;
  /** At least 32 characters; signs cookies. */
  secret: string;
  mail: MailSender;
  /** Whether a sign-in link may be mailed to this address (ours: only to accounts we know). */
  mayReceiveLink: (email: string) => boolean;
  log?: (level: string, message: string) => void;
  /** How long close() waits for mail still being sent (default 10 s). */
  mailDrainMs?: number;
  /** Sign-in links asked for in the browser: requests per client address, mails per e-mail (defaults below). */
  limits?: { perClient?: number; perEmail?: number; windowMs?: number };
}

const DEFAULT_LIMITS = { perClient: 10, perEmail: 3, windowMs: 15 * 60 * 1000 };

export interface BuiltinAdapter extends AuthenticationAdapter {
  /** A one-time sign-in link for a server command to print, never mailed. */
  issueSignInLink(email: string, returnTo: string): Promise<string>;
}

const safeReturn = (returnTo: string) => (returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/');

/** Better Auth's own routes: only OPEN_ROUTES, with the caller's address as our listener saw it. */
async function betterAuthRoute(handler: (request: Request) => Promise<Response>, request: Request, client: string) {
  if (!OPEN_ROUTES.has(`${request.method} ${new URL(request.url).pathname}`)) {
    return new Response('Not found', { status: 404 });
  }
  const headers = new Headers(request.headers);
  headers.set(CLIENT_HEADER, client);
  return handler(new Request(request, { headers }));
}

/**
 * The sign-in database. Other processes open this file too (`foliwake account link`, a second service, a test
 * issuing a link). Without these settings a reader met a writer's lock at once ("Failed to get session", a 500
 * on any dashboard request): WAL lets readers go on while one writes, and a writer waits its turn instead.
 */
function openAuthDatabase(file: string): DatabaseSync {
  const database = new DatabaseSync(file);
  useWal(database);
  return database;
}

/**
 * On https its cookies are `__Host-` ones (Secure, Path=/, no Domain), which a page on a sibling host
 * cannot set; Better Auth would prefix them `__Secure-`, which a sibling can. On http they keep plain names.
 */
function hostOnlyCookies(publicOrigin: string) {
  if (!publicOrigin.startsWith('https:')) return {};
  return {
    useSecureCookies: false,
    cookiePrefix: '__Host-better-auth',
    defaultCookieAttributes: { secure: true, path: '/' },
  };
}

/** More than the tables and indexes there are: each failure means that another process made one of them. */
const MIGRATION_TRIES = 20;
const MADE_MEANWHILE = /already exists|duplicate column/i;

/**
 * Makes the tables of Better Auth, which looks what is missing and then creates it: another process that opens the same
 * new database may have made some in between. It then looks again. The database is closed when it cannot be made ready.
 */
async function migrated(database: DatabaseSync, options: Parameters<typeof getMigrations>[0]): Promise<void> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await (await getMigrations(options)).runMigrations();
    } catch (error) {
      if (tries < MIGRATION_TRIES && MADE_MEANWHILE.test(String(error))) continue;
      database.close();
      throw error;
    }
  }
}

export async function createBuiltinAdapter(options: BuiltinOptions): Promise<BuiltinAdapter> {
  if (options.secret.length < 32) throw new TypeError('The authentication secret must be at least 32 characters long.');
  // A link a server command asked for goes to that call instead of the mail; per call, so a browser's
  // request or another command at the same time keeps its own link.
  const capture = new AsyncLocalStorage<(url: string) => void>();
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const perClient = new RateLimit(limits.perClient, limits.windowMs);
  const perEmail = new RateLimit(limits.perEmail, limits.windowMs);
  const pendingMail = new Set<Promise<void>>();
  const database = openAuthDatabase(options.file);
  const auth = betterAuth({
    baseURL: options.publicOrigin,
    basePath: BUILTIN_BASE_PATH,
    secret: options.secret,
    database,
    trustedOrigins: [options.publicOrigin],
    telemetry: { enabled: false },
    // No spans of its own (and no load of @opentelemetry/api): the engine's traces come from src/observability only.
    experimental: { instrumentation: { enabled: false } },
    logger: { level: 'warn', log: (level, message) => options.log?.(level, message) },
    // Its own limits on its routes (verify, sign-out), also outside production mode.
    rateLimit: { enabled: true, storage: 'memory' },
    // The caller's address as our listener saw it; a client's own header of that name is replaced.
    advanced: { ipAddress: { ipAddressHeaders: [CLIENT_HEADER] }, ...hostOnlyCookies(options.publicOrigin) },
    plugins: [
      magicLink({
        expiresIn: LINK_TTL_S,
        storeToken: 'hashed',
        sendMagicLink: async ({ email, url }) => {
          const toCommand = capture.getStore();
          if (toCommand) return toCommand(url);
          if (!options.mayReceiveLink(email)) return; // no mail to strangers; the page says the same either way
          // Not awaited: neither the mail service's latency nor its failure may tell a known address from an unknown one.
          const sending: Promise<void> = options.mail
            .send({ to: email, subject: 'Sign in to Foliwake', text: `Sign in to Foliwake: ${url}\n\nThe link works once, for ${LINK_TTL_S / 60} minutes. If you did not ask for it, ignore this mail.` })
            .catch((error: unknown) => options.log?.('error', `sign-in mail failed: ${error instanceof Error ? error.message : String(error)}`))
            .finally(() => pendingMail.delete(sending));
          pendingMail.add(sending);
        },
      }),
    ],
  });
  await migrated(database, auth.options);

  const requestLink = (email: string, returnTo: string, headers: Headers) => auth.api.signInMagicLink({ body: { email, callbackURL: safeReturn(returnTo) }, headers });

  return {
    provider: 'builtin',

    async identify(request) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return null;
      const identity: Identity = { provider: 'builtin', subject: session.user.id, email: session.user.email, emailVerified: session.user.emailVerified };
      return identity;
    },

    async handle(request, client) {
      const url = new URL(request.url);
      if (url.pathname.startsWith(`${BUILTIN_BASE_PATH}/`)) return betterAuthRoute(auth.handler, request, client);
      const font = pageFontResponse(request.method, url.pathname);
      if (font) return font;
      if (url.pathname !== SIGN_IN_PAGE) return null;
      const returnTo = safeReturn(url.searchParams.get('returnTo') ?? '/');
      if (request.method === 'GET') return html(200, signInForm(returnTo));
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      if (request.headers.get('origin') !== options.publicOrigin) return new Response('Cross-origin requests are refused.', { status: 403 });
      const email = String((await request.formData()).get('email') ?? '').trim().toLowerCase().slice(0, 254);
      if (!perClient.hit(client)) return html(429, TOO_MANY);
      // Never refused per address (anyone may name it): past its limit no mail, a link already mailed still works.
      if (email.includes('@') && perEmail.hit(email)) {
        try {
          await requestLink(email, returnTo, new Headers());
        } catch (error) {
          options.log?.('error', `sign-in link failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return html(200, mailSent(returnTo), 'Check your mail');
    },

    signInUrl: (returnTo) => `${SIGN_IN_PAGE}?returnTo=${encodeURIComponent(safeReturn(returnTo))}`,

    async issueSignInLink(email, returnTo) {
      let link = '';
      await capture.run((url) => void (link = url), () => requestLink(email, returnTo, new Headers()));
      if (!link) throw new Error('No sign-in link was issued.');
      return link;
    },

    /** Waits (bounded) for mail still being sent, then closes its database. */
    async close() {
      // The timer stays referenced: it is what keeps the process alive while the mail drains, so
      // the database is closed afterwards. It is cleared as soon as the mail is done.
      if (pendingMail.size) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([Promise.allSettled([...pendingMail]), new Promise((resolve) => (timer = setTimeout(resolve, options.mailDrainMs ?? MAIL_DRAIN_MS)))]);
        clearTimeout(timer);
      }
      database.close();
    },
  };
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function html(status: number, body: string, title = 'Sign in'): Response {
  // Its own policy (../shared/plain-page.ts). Its own referrer policy too, whichever listener serves it:
  // `same-origin`, because under `no-referrer` the browser posts the form with `Origin: null` and the check
  // above refuses it.
  return new Response(plainPage(title, body), {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': PLAIN_PAGE_CSP,
      'referrer-policy': 'same-origin',
    },
  });
}

const signInPath = (returnTo: string): string => `${SIGN_IN_PAGE}?returnTo=${escape(encodeURIComponent(returnTo))}`;

/** For a server without mail: the commands that print a link instead, folded away. */
const NO_MAIL =
  '<details><summary>No email on this server?</summary>' +
  '<p>Run <code>foliwake account link --email you@example.org</code> on the server. ' +
  'With Docker: <code>foliwake docker link &lt;instance&gt;</code>.</p></details>';

function signInForm(returnTo: string): string {
  return `<h1>Sign in</h1><form method="post" action="${signInPath(returnTo)}">
<div class="field"><label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="email" required></div>
<button type="submit">Email me a sign-in link</button></form>${NO_MAIL}`;
}

const MAIL_GLYPH =
  '<svg class="mark" viewBox="0 0 40 40" aria-hidden="true"><rect x="6" y="11" width="28" height="19" rx="2" ' +
  'fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M7 12.5l13 9.5 13-9.5" fill="none" ' +
  'stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';

/** The same answer for any address (the address itself is not repeated): whether it has an account is never told. */
function mailSent(returnTo: string): string {
  return `${MAIL_GLYPH}<h1>Check your mail</h1>
<p>If this address has an account here, a sign-in link is on its way.</p>
<p class="hint">It works once, for ${LINK_TTL_S / 60} minutes.
<a href="${signInPath(returnTo)}">Use another address</a></p>`;
}

const TOO_MANY = '<h1>Too many sign-in requests</h1><p>Wait a quarter of an hour and try again.</p>';

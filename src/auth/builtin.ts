// The built-in authentication adapter (Docker and self-hosted): Better Auth with
// its magic-link plugin only, on its own SQLite file. Better Auth owns sign-in
// tokens, cookies and sessions; it knows nothing of organisations or roles,
// which stay ours (src/accounts).
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';

import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { magicLink } from 'better-auth/plugins';

import { FAVICON_LINK } from '../shared/favicon.js';
import { RateLimit } from '../shared/rate-limit.js';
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

/**
 * The sign-in database. Other processes open this file too (`foliwake account link`, a second service, a test
 * issuing a link). Without these settings a reader met a writer's lock at once ("Failed to get session", a 500
 * on any dashboard request): WAL lets readers go on while one writes, and a writer waits its turn instead.
 */
function openAuthDatabase(file: string): DatabaseSync {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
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
  await (await getMigrations(auth.options)).runMigrations();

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
      if (url.pathname.startsWith(`${BUILTIN_BASE_PATH}/`)) {
        if (!OPEN_ROUTES.has(`${request.method} ${url.pathname}`)) return new Response('Not found', { status: 404 });
        const headers = new Headers(request.headers);
        headers.set(CLIENT_HEADER, client);
        return auth.handler(new Request(request, { headers }));
      }
      if (url.pathname !== SIGN_IN_PAGE) return null;
      const returnTo = safeReturn(url.searchParams.get('returnTo') ?? '/');
      if (request.method === 'GET') return html(200, signInForm(returnTo));
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      if (request.headers.get('origin') !== options.publicOrigin) return new Response('Cross-origin requests are refused.', { status: 403 });
      const email = String((await request.formData()).get('email') ?? '').trim().toLowerCase().slice(0, 254);
      if (!perClient.hit(client)) return html(429, '<h1>Too many sign-in requests</h1><p>Wait a quarter of an hour and try again.</p>');
      // Never refused per address (anyone may name it): past its limit no mail, a link already mailed still works.
      if (email.includes('@') && perEmail.hit(email)) {
        try {
          await requestLink(email, returnTo, new Headers());
        } catch (error) {
          options.log?.('error', `sign-in link failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return html(200, '<h1>Check your mail</h1><p>If this address has an account here, a sign-in link is on its way. It works once, for 15 minutes.</p>');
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

function html(status: number, body: string): Response {
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · Foliwake</title>${FAVICON_LINK}
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem}input,button{font:inherit;padding:.4rem}input{width:100%;box-sizing:border-box}</style></head><body>${body}</body></html>`;
  // Its own policy: the page has inline styles, an inline favicon and posts to itself; nothing else. Its own
  // referrer policy too, whichever listener serves it: `same-origin`, because under
  // `no-referrer` the browser posts the form with `Origin: null` and the check above refuses it.
  return new Response(page, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'",
      'referrer-policy': 'same-origin',
    },
  });
}

function signInForm(returnTo: string): string {
  return `<h1>Sign in to Foliwake</h1><form method="post" action="${SIGN_IN_PAGE}?returnTo=${escape(encodeURIComponent(returnTo))}">
<label for="email">E-mail</label><input id="email" name="email" type="email" autocomplete="email" required><p><button type="submit">E-mail me a sign-in link</button></p></form>`;
}

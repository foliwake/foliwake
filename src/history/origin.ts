// Read-only historical origin (design note §2–§7). One loopback listener
// serves every configured site's published history on hosts
// `r-<release>--<site>.<historyDomain>`; each host is exactly one committed
// live site release, rendered from its own content release AND its own
// recorded code release — never the live/preview pointer, today's code, a
// source or the CMS.
//
// Per request: Host (421) → method (405) → grant redemption or session (401)
// → release on the site's committed chain (404) → object, verified against
// its recorded digest. A missing or corrupt object is an honest error; nothing
// is ever fetched from live in its place. The listener only has `get` on the
// stores: it cannot write, publish, roll back or call a source.
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';

import { admittedReads } from '@foliwake/origin/record-admission';
import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';

import type { ContentEntry } from '../publish/records.js';
import { KeptValues } from '../shared/kept-values.js';
import type { ShellRecord } from '../publish/code.js';
import { composeReleasePage, normalizeHost } from '@foliwake/origin/server';
import { isFragmentPage } from '@foliwake/release-formats/site-chrome';
import { HISTORY_COOKIE, HistoryAccess, type HistorySession, historyCookie } from './access.js';
import { ASSET_PREFIX, BANNER_CSS, BANNER_CSS_PATH, PAGE_CSS, PAGE_CSS_PATH, WRAPPER_VERSION, bannerHtml, messageDocument, wrapDocument } from './banner.js';
import { type HistoryEntry, SiteHistory, stateDatabaseLookup } from './chain.js';
import { DEFAULT_HISTORY_DOMAIN, historyDomainProblem, historyHostName, historySiteProblem, parseHistoryHost } from './hosts.js';
import { historicalBody, historicalChrome } from './page-body.js';
import { BASE_HEADERS, HTML_NO_STORE, TEXT_NO_STORE, pageCsp } from './headers.js';
import {
  type Availability,
  type HistoryPages,
  type HistoryServiceOptions,
  type HistorySiteConfig,
  type ReleaseView,
  type SiteResolver,
  type SiteState,
  HISTORY_PAGES_DEFAULT,
  HistoryProblem,
} from './origin-types.js';
import { checkAvailability, listPages, readDescriptor, readShell, readTemplates, readView } from './origin-records.js';
import { type HistoryAssetSteps, historyAssetStep, historyAssetSteps } from './origin-assets.js';

const NOTHING_SHOWN = 'Nothing from the current website is shown in its place.';

export {
  type Availability,
  type HistoryPages,
  type HistoryServiceOptions,
  type HistorySiteConfig,
  type SiteResolver,
  HISTORY_PAGES_DEFAULT,
  HISTORY_PAGES_MAX,
  HistoryProblem,
} from './origin-types.js';

export const ENTER_PATH = `${ASSET_PREFIX}enter`;

export class HistoryService {
  readonly domain: string;
  readonly access: HistoryAccess;
  readonly #sites = new Map<string, SiteState>();
  readonly #adminOrigin: string | null;
  readonly #scheme: 'http' | 'https';
  readonly #publicUrl: ((siteId: string, release: string) => string | null) | null;
  readonly #log: (text: string) => unknown;
  #port = 0;
  readonly #assets = historyAssetSteps({
    send: (...args) => this.#send(...args),
    asset: historyAssetStep({ send: (...args) => this.#send(...args), log: (text) => this.#log(text) }).asset,
  });

  readonly #resolve: (siteId: string) => Promise<HistorySiteConfig | null>;

  constructor({ sites, domain = DEFAULT_HISTORY_DOMAIN, adminAlive, adminOrigin = null, scheme = 'http', publicUrl = null, now, log = (text) => process.stderr.write(`${text}\n`) }: HistoryServiceOptions) {
    const problem = historyDomainProblem(domain);
    if (problem) throw new TypeError(problem);
    this.domain = domain;
    this.access = new HistoryAccess({ adminAlive, secure: scheme === 'https', ...(now ? { now } : {}) });
    this.#adminOrigin = adminOrigin;
    this.#scheme = scheme;
    this.#publicUrl = publicUrl;
    this.#log = log;
    if (Array.isArray(sites)) {
      const byId = new Map<string, HistorySiteConfig>();
      for (const config of sites) {
        if (byId.has(config.id)) throw new TypeError(`Duplicate site id ${config.id}`);
        byId.set(config.id, config);
      }
      this.#resolve = async (id) => byId.get(id) ?? null;
    } else this.#resolve = async (id) => (sites as SiteResolver)(id);
  }

  // The site's state, rebuilt when its configuration key (e.g. storage target) changes.
  async #state(siteId: string): Promise<SiteState | null> {
    const config = await this.#resolve(siteId);
    if (!config || config.id !== siteId) return null;
    const known = this.#sites.get(siteId);
    if (known && known.key === (config.key ?? null)) {
      known.config = { ...config, store: known.config.store };
      return known;
    }
    const hosts = new Set<string>();
    for (const host of config.liveHosts) hosts.add(host.toLowerCase());
    if (config.liveUrl) {
      try {
        hosts.add(new URL(config.liveUrl).hostname.toLowerCase());
      } catch {
        /* an unusable liveUrl adds no host */
      }
    }
    const state: SiteState = {
      config,
      key: config.key ?? null,
      hosts,
      records: new KeptValues(),
      reader: createRawReader(admittedReads(config.store)),
      history: new SiteHistory({ site: config.id, store: config.store, lookup: config.lookup ?? stateDatabaseLookup(config.dbPath) }),
    };
    this.#sites.set(siteId, state);
    return state;
  }

  /** The listener port (set by listen()); URLs carry it unless it is the scheme default. */
  set port(port: number) {
    this.#port = port;
  }

  get port(): number {
    return this.#port;
  }

  async #site(siteId: string): Promise<SiteState> {
    const site = await this.#state(siteId);
    if (!site) throw new HistoryProblem(404, 'site-unknown', `No history for site ${siteId}.`);
    return site;
  }

  /** Why a site has no history hosts (or null). */
  siteProblem(siteId: string): string | null {
    return historySiteProblem(siteId);
  }

  async history(siteId: string): Promise<SiteHistory> {
    return (await this.#site(siteId)).history;
  }

  /** The history URL of a release (no grant), or null when the site cannot have history hosts. */
  releaseUrl(siteId: string, release: string, pagePath = '/'): string | null {
    const host = historyHostName(siteId, release, this.domain);
    if (!host) return null;
    if (this.#publicUrl) {
      const base = this.#publicUrl(siteId, release);
      if (!base) return null;
      return `${base.replace(/\/$/, '')}${pagePath}`;
    }
    const port = this.#port && !((this.#scheme === 'http' && this.#port === 80) || (this.#scheme === 'https' && this.#port === 443)) ? `:${this.#port}` : '';
    return `${this.#scheme}://${host}${port}${pagePath}`;
  }

  /**
   * Opens a release for an authenticated admin session: checks it is published
   * history of the site and returns the single-use entry URL.
   */
  async open({ site, release, adminSession, timeZone = null, path: pagePath = '/' }: { site: string; release: string; adminSession: string; timeZone?: string | null; path?: string }): Promise<{ url: string; entry: HistoryEntry } | null> {
    const state = await this.#site(site);
    if (historySiteProblem(site)) throw new HistoryProblem(422, 'site-has-no-history-host', historySiteProblem(site) as string);
    const entry = await state.history.entry(release);
    if (!entry) return null;
    // The URL is built and checked BEFORE a grant exists: no grant for an unusable address.
    const enter = this.releaseUrl(site, release, ENTER_PATH);
    const expectedHost = historyHostName(site, release, this.domain);
    let usable = false;
    try {
      const url = enter ? new URL(enter) : null;
      usable = !!url && (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname === expectedHost && url.pathname === ENTER_PATH && !url.search;
    } catch {
      usable = false;
    }
    if (!enter || !usable) {
      throw new HistoryProblem(422, 'no-history-url', `No usable history address for site ${site} on ${this.domain} (got ${JSON.stringify(enter)}). Set addresses.historyDomain (and addresses.scheme) in the configuration, or start foliwake admin with --history-domain <host>.`);
    }
    const token = this.access.issue({ site, release, adminSession, timeZone, path: pagePath });
    return { url: `${enter}?grant=${token}`, entry };
  }

  // ------------------------------------------------------------ store reads

  #shell(state: SiteState, view: ReleaseView): Promise<ShellRecord> {
    return readShell(state, view);
  }

  #templates(state: SiteState, view: ReleaseView): Promise<unknown> {
    return readTemplates(state, view);
  }

  #descriptor(state: SiteState, view: ReleaseView): Promise<unknown> {
    return readDescriptor(state, view);
  }

  #view(state: SiteState, release: string): Promise<ReleaseView | null> {
    return readView(state, release);
  }

  // ------------------------------------------------------------ pages

  /**
   * The pages of one published version (its own content release, never the
   * current one), sorted by path, a page at a time: the start page to open
   * when `/` is absent. `openable` is false for a path a grant cannot open
   * (src/history/access.ts). The cursor is an offset into the immutable
   * list; an unusable one is a RangeError. Null: not published history.
   */
  async pages(siteId: string, release: string, { cursor = null, limit = HISTORY_PAGES_DEFAULT }: { cursor?: string | null; limit?: number } = {}): Promise<HistoryPages | null> {
    const state = await this.#site(siteId);
    return listPages(state, release, { cursor, limit });
  }

  // ------------------------------------------------------------ availability

  /**
   * Checks every object one release needs (records, page bodies, media,
   * declared code files) against its recorded digest. Explicit request only;
   * reads one release's objects, never the bucket.
   */
  async availability(siteId: string, release: string): Promise<Availability | null> {
    const state = await this.#site(siteId);
    return checkAvailability(state, release);
  }

  // ------------------------------------------------------------ HTTP

  #send(req: IncomingMessage, res: ServerResponse, status: number, headers: OutgoingHttpHeaders, body: string | Buffer): void {
    res.writeHead(status, { ...BASE_HEADERS, ...headers, ...(typeof body === 'string' || Buffer.isBuffer(body) ? { 'Content-Length': Buffer.byteLength(body) } : {}) });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  #historyUrl(siteId: string): string | null {
    return this.#adminOrigin ? `${this.#adminOrigin}/#/sites/${encodeURIComponent(siteId)}/history` : null;
  }

  #banner(state: SiteState, view: ReleaseView, session: HistorySession, notice: string | null = null): string {
    return bannerHtml({
      liveFrom: view.entry.liveFrom,
      approximate: view.entry.timeQuality !== 'exact',
      timeZone: session.timeZone,
      historyUrl: this.#historyUrl(state.config.id),
      currentUrl: state.config.liveUrl ?? null,
      release: view.entry.release,
      notice,
    });
  }

  #message(req: IncomingMessage, res: ServerResponse, status: number, kind: string, title: string, lines: string[], banner: string | null = null): void {
    this.#send(req, res, status, { ...HTML_NO_STORE, 'X-Foliwake-History-Problem': kind }, messageDocument({ title, lines, banner }));
  }

  /** The request listener. */
  readonly listener = (req: IncomingMessage, res: ServerResponse): void => {
    this.#handle(req, res).catch((error: unknown) => {
      this.#log(`[history] internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      this.#send(req, res, 500, TEXT_NO_STORE, 'Internal error\n');
    });
  };

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (typeof req.url !== 'string' || !req.url.startsWith('/')) return this.#send(req, res, 400, TEXT_NO_STORE, 'Bad request target\n');
    const host = normalizeHost(req.headers.host);
    const parsed = host ? parseHistoryHost(host, this.domain) : null;
    if (!parsed) return this.#send(req, res, 421, TEXT_NO_STORE, 'Misdirected request: this listener answers history hosts only.\n');
    const state = await this.#state(parsed.site);
    if (!state) return this.#send(req, res, 404, TEXT_NO_STORE, 'Unknown host\n');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return this.#send(req, res, 405, { ...TEXT_NO_STORE, Allow: 'GET, HEAD', Connection: 'close' }, 'History is read-only: only GET and HEAD are allowed.\n');
    }
    let url: URL;
    try {
      url = new URL(req.url, 'http://history.invalid');
    } catch {
      return this.#send(req, res, 400, TEXT_NO_STORE, 'Bad request target\n');
    }
    const pathname = url.pathname;
    const { site, release } = parsed;

    if (pathname === ENTER_PATH) {
      const redeemed = await this.access.redeem(url.searchParams.get('grant'), site, release);
      if (!redeemed) {
        return this.#message(req, res, 403, 'grant-invalid', 'History link expired', ['This history link is invalid, already used or expired.', 'Open the version again from History in the Foliwake admin.']);
      }
      return this.#send(req, res, 303, { ...TEXT_NO_STORE, Location: redeemed.path, 'Set-Cookie': historyCookie(redeemed.id, { secure: this.#scheme === 'https' }) }, 'See Other\n');
    }
    if (pathname === BANNER_CSS_PATH || pathname === PAGE_CSS_PATH) {
      // Wrapper styles only (no historical data).
      return this.#send(req, res, 200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'private, max-age=300' }, pathname === BANNER_CSS_PATH ? BANNER_CSS : PAGE_CSS);
    }
    const session = await this.access.check(req, site, release);
    if (!session) {
      res.setHeader('WWW-Authenticate', 'Cookie realm="foliwake history"');
      return this.#message(req, res, 401, 'unauthenticated', 'Sign-in required', ['Historical versions are visible only to signed-in administrators of this site.', 'Open the version from History in the Foliwake admin.']);
    }
    if (pathname.startsWith(ASSET_PREFIX)) return this.#send(req, res, 404, TEXT_NO_STORE, 'Not found\n');

    try {
      const view = await this.#view(state, release);
      if (!view) return this.#message(req, res, 404, 'not-published', 'No such published version', ['This address does not name a published version of this site.']);
      const headers = {
        'X-Foliwake-History-Release': release,
        'X-Content-Release': view.sr.content_release,
        'X-Code-Release': view.sr.code_release,
      };
      if (/[\\\0]/.test(pathname) || pathname.split('/').some((s) => s === '.' || s === '..')) return this.#send(req, res, 404, { ...TEXT_NO_STORE, ...headers }, 'Not found\n');
      const segments = pathname.split('/').slice(1);
      if (segments[0] === 'code' && segments.length >= 3) return await this.#code(req, res, state, view, segments, headers);
      if (segments[0] === 'media' && segments.length === 2) return await this.#media(req, res, state, view, segments[1] ?? '', headers);
      return await this.#page(req, res, state, view, session, pathname, headers);
    } catch (error) {
      if (!(error instanceof HistoryProblem)) throw error;
      this.#log(`[history] ${site} ${release} ${pathname}: ${error.status} ${error.kind}: ${error.message}`);
      const lines = error.kind === 'store-unreachable' ? ['The storage of this site did not answer. Please try again shortly.'] : [error.message, 'Nothing from the current website is shown in its place.'];
      return this.#message(req, res, error.status, error.kind, error.status === 503 ? 'Temporarily unavailable' : 'This version is unavailable', lines);
    }
  }

  #code(...args: Parameters<HistoryAssetSteps['code']>): Promise<void> {
    return this.#assets.code(...args);
  }

  #media(...args: Parameters<HistoryAssetSteps['media']>): Promise<void> {
    return this.#assets.media(...args);
  }

  async #page(req: IncomingMessage, res: ServerResponse, state: SiteState, view: ReleaseView, session: HistorySession, pathname: string, headers: Record<string, string>): Promise<void> {
    const entry: ContentEntry | null = Object.hasOwn(view.cr.entries, pathname) ? (view.cr.entries[pathname] ?? null) : null;
    const shell = entry ? await this.#shell(state, view) : null;
    // A chrome fragment is part of the other pages of the version, not a page of its own.
    if (!entry || !shell || isFragmentPage(shell.chrome, view.cr.entries, pathname)) {
      const what = entry ? 'was the header or footer of other pages' : 'did not exist';
      const lines = [`${pathname} ${what} in this published version.`, NOTHING_SHOWN];
      const banner = this.#banner(state, view, session, 'This page did not exist in this version.');
      return this.#message(req, res, 404, 'page-not-in-version', 'Page not in this version', lines, banner);
    }
    const versions = new Set([view.sr.html_contract, view.cr.html_contract, view.cd.html_contract, shell.html_contract]);
    if (versions.size !== 1) throw new HistoryProblem(500, 'incompatible-release', `The records of this version disagree on html_contract (${[...versions].join(', ')}).`);
    const rewritten = await historicalBody(state, pathname, entry);
    const chrome = await historicalChrome(state, view, shell, entry);
    // Read only for a page that uses components (its stylesheet links).
    const descriptor = (entry.metadata?.components ?? []).length > 0 ? await this.#descriptor(state, view) : null;
    const templates = entry.metadata?.template ? await this.#templates(state, view) : null;
    const body = Buffer.from(rewritten.html, 'utf8');
    const codeBase = `/code/${view.sr.code_release}/`;
    const htmlContract = view.cr.html_contract;
    const page = { entry, codeBase, shell, htmlContract, body, descriptor, templates, chrome };
    const document = composeReleasePage({ ...page, env: 'live' });
    const html = wrapDocument(document, this.#banner(state, view, session));
    return this.#send(req, res, 200, {
      ...HTML_NO_STORE,
      ...headers,
      'Content-Security-Policy': pageCsp(`/code/${view.sr.code_release}/`),
      'X-Foliwake-History-Wrapper': WRAPPER_VERSION,
      'X-Foliwake-Body-Digest': entry.body,
      'X-Foliwake-History-Rewritten-Links': String(rewritten.rewritten),
      'X-Foliwake-History-Time': `${view.entry.liveFrom}; ${view.entry.timeQuality}`,
    }, html);
  }

  /** Starts the loopback listener. */
  async listen({ port, host = '127.0.0.1' }: { port: number; host?: string }): Promise<http.Server> {
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') throw new Error(`The history listener binds to loopback only; ${host} is not allowed.`);
    const server = http.createServer(this.listener);
    server.headersTimeout = 20_000;
    server.requestTimeout = 60_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    this.#port = typeof address === 'object' && address ? address.port : port;
    return server;
  }
}

export { HISTORY_COOKIE };

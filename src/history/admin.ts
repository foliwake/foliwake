// The admin side of website history (design note §1, §3): the dashboard API
// (`/api/sites/:id/history…`, mounted by src/admin/server.ts behind its
// session, CSRF and Origin checks) and the history listener, which runs in
// the admin process because history access is derived from the in-memory
// admin session.
//
// Routes (read-only on the bucket, except the named-versions object):
//   GET  /history?cursor=&limit=        published versions, newest first
//   GET  /history/at?time=<ISO-8601>    the version live at that instant
//   POST /history/<sr>/check            availability of one version (explicit)
//   GET  /history/<sr>/pages?cursor=&limit=  the pages of one version, by path
//   POST /history/<sr>/open             single-use entry URL for this admin session
//   ---- named versions (src/history/names.ts; overnight task 2026-10-25 §D)
//   GET  /history/names?cursor=&limit=  named versions, newest publication first (one object read)
//   GET  /history/<sr>                  the history entry of one published version
//   PUT  /history/<sr>/name             {name, expectedRevision} → give or change its name
//   POST /history/<sr>/name/remove      {expectedRevision} → remove its name (history untouched)
//   The only bucket writes of this module: conditional writes of
//   history/named-versions.json. Mutations arrive only as PUT/POST, i.e.
//   behind the admin's session, CSRF and Origin checks (src/admin/server.ts).
import type { Server } from 'node:http';

import { ApiError, type ApiErrorExtra } from '../admin/errors.js';
import { historyUrlOf } from '../sites/addresses.js';
import type { Site } from '../sites/config.js';
import { siteLinks } from '../sites/urls.js';
import { openStore } from '../store/index.js';
import type { Store } from '../store/types.js';
import { HistoryUnavailable, SITE_RELEASE_PATTERN } from './chain.js';
import { DEFAULT_HISTORY_DOMAIN, historyDomainProblem, historyHostName } from './hosts.js';
import { openablePath } from './access.js';
import { withLivePages } from './entry-pages.js';
import { HISTORY_PAGES_DEFAULT, type HistorySiteConfig, HistoryProblem, HistoryService } from './origin.js';
import { NAME_MAX_LENGTH, NAMES_MAX, NameProblem, NamedVersions, expectedRevision, validateName } from './names.js';
import { log as logOf } from '../observability/logging.js';
import { namesOptionsOf } from './names-lease.js';

export interface AdminHistoryOptions {
  /** The site of the current configuration (null: unknown or unresolved). */
  site: (siteId: string) => Promise<Site | null>;
  /** Is this admin session still signed in (no refresh)? */
  adminAlive: (adminSession: string) => boolean | Promise<boolean>;
  /** History domain: `--history-domain` override, else `addresses.historyDomain`, else history.localhost. */
  domain?: string | null;
  /** Listener port (0: any free port). */
  port?: number;
  /** `addresses.scheme` for a hosted (non-localhost) history domain: https sets the Secure cookie flag. */
  scheme?: 'http' | 'https' | null;
  /** The port browsers use for history hosts when it is not the listener's (`foliwake server`'s one port). */
  publicPort?: number | null;
  log?: (text: string) => unknown;
  /** Test hook: the writable store of a site's named-versions object (default: the site's S3 bucket). */
  namesStore?: (site: Site) => Pick<Store, 'get' | 'putCreateOnly' | 'putIfMatch'>;
}

/** The history server's log (category ['foliwake', 'history']); a caller may pass its own. */
const historyLog = logOf('history');

const isLocalName = (domain: string): boolean => domain === 'localhost' || domain.endsWith('.localhost');

/** `:<port>` unless the port is absent or the scheme's default. */
function portSuffix(scheme: 'http' | 'https', port: number | null): string {
  if (!port) return '';
  return (scheme === 'http' && port === 80) || (scheme === 'https' && port === 443) ? '' : `:${port}`;
}

export interface AdminHistory {
  service: HistoryService;
  server: Server;
  port: number;
  domain: string;
  /** Handles `/history…` below `/api/sites/:id`; returns [status, payload]. */
  api(input: { method: string; rest: string; siteId: string; adminSession: string; query: URLSearchParams; body: Record<string, unknown> }): Promise<[number, unknown]>;
  close(): Promise<void>;
}

export async function startAdminHistory(options: AdminHistoryOptions & { adminOrigin: string }): Promise<AdminHistory> {
  const { site, adminAlive, domain = null, port = 0, scheme = null, adminOrigin } = options;
  const { publicPort = null, namesStore } = options;
  const log = options.log ?? ((text: string) => historyLog.warn`${text}`);
  const effective = domain ?? DEFAULT_HISTORY_DOMAIN;
  const problem = historyDomainProblem(effective);
  if (problem) throw new TypeError(problem);
  const sites = new Map<string, Site>();
  const hostedScheme = scheme ?? 'https';
  const resolve = async (siteId: string): Promise<HistorySiteConfig | null> => {
    const current = await site(siteId).catch(() => null);
    if (!current || current.missingCredentials.length) return null;
    sites.set(siteId, current);
    const links = siteLinks(current);
    return {
      id: current.id,
      key: current.storageTarget,
      store: openStore(current.store as Parameters<typeof openStore>[0]),
      liveHosts: current.liveHosts,
      liveUrl: links.live.base,
      dbPath: current.dbPath,
    };
  };
  const service = new HistoryService({
    sites: resolve,
    domain: effective,
    adminAlive,
    adminOrigin,
    scheme: isLocalName(effective) ? 'http' : hostedScheme,
    // A hosted history domain is reached through its configured address (the
    // address resolver); a localhost domain through this listener directly.
    publicUrl: isLocalName(effective)
      ? null
      : (siteId, release) => {
          // Always the EFFECTIVE domain (override or configured): the address
          // resolver's URL when it is for this domain, else the same form built here.
          const s = sites.get(siteId);
          const pattern = s?.addresses?.historyUrlPattern ?? null;
          if (pattern && pattern.endsWith(`--${siteId}.${effective}`)) return historyUrlOf({ historyUrlPattern: pattern }, release.slice(3));
          const host = historyHostName(siteId, release, effective);
          return host ? `${hostedScheme}://${host}${portSuffix(hostedScheme, publicPort)}/` : null;
        },
    log,
  });
  const server = await service.listen({ port });
  const listenerPort = service.port;
  // History links carry the public port; the listener keeps its own.
  if (publicPort) service.port = publicPort;

  async function siteOf(siteId: string): Promise<Site> {
    const current = await site(siteId);
    if (!current) throw new ApiError(404, 'SITE_UNKNOWN', `There is no resolvable site "${siteId}" in this configuration.`);
    if (current.missingCredentials.length) throw new ApiError(422, 'CREDENTIALS_MISSING', `Credential variable(s) ${current.missingCredentials.join(', ')} not set on the server; the bucket was not read.`);
    return current;
  }

  const releaseOf = (value: string): string => {
    if (!SITE_RELEASE_PATTERN.test(value)) throw new ApiError(400, 'BAD_REQUEST', 'Malformed release ID.');
    return value;
  };

  // ---- named versions: one NamedVersions per site; mutations of a site run one at a time in this process
  // (the conditional write still guards against other processes and lost races).
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(siteId: string, work: () => Promise<T>): Promise<T> => {
    const run = (queues.get(siteId) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    queues.set(siteId, tail);
    void tail.then(() => {
      if (queues.get(siteId) === tail) queues.delete(siteId);
    });
    return run;
  };
  // Each change inside the site's state lease, its binding checked there (names-lease.ts).
  const namesOf = (current: Site): NamedVersions => new NamedVersions(namesOptionsOf(current, namesStore));
  // ---- end named versions

  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof NameProblem) {
        // NAME_CONFLICT carries the current revision AND the current name (null: no name now).
        const extra: ApiErrorExtra & { current?: unknown } = { ...(error.extra.fields ? { fields: error.extra.fields } : {}), ...('currentRevision' in error.extra ? { currentRevision: error.extra.currentRevision ?? null, current: error.extra.current ?? null } : {}) };
        throw new ApiError(error.status, error.code, error.message, extra);
      }
      if (error instanceof HistoryUnavailable) throw new ApiError(error.problem === 'store-unreachable' ? 503 : 500, 'HISTORY_UNAVAILABLE', error.message);
      if (error instanceof HistoryProblem) throw new ApiError(error.status, `HISTORY_${error.kind.toUpperCase().replace(/-/g, '_')}`, error.message);
      throw error;
    }
  }

  async function api({ method, rest, siteId, adminSession, query, body }: Parameters<AdminHistory['api']>[0]): Promise<[number, unknown]> {
    const current = await siteOf(siteId);
    const hostProblem = service.siteProblem(siteId);
    if (rest === '/history' && method === 'GET') {
      return guarded(async () => {
        const limit = Number(query.get('limit') ?? 20);
        const cursor = query.get('cursor');
        let page;
        try {
          page = await (await service.history(siteId)).page({ cursor: cursor || null, limit });
        } catch (error) {
          if (error instanceof RangeError) throw new ApiError(400, 'BAD_CURSOR', 'The page cursor is not a known version; reload the history.');
          throw error;
        }
        page.entries = await withLivePages(current, page.entries);
        return [200, { ...page, domain: effective, browsable: hostProblem === null, problem: hostProblem, availability: 'not_checked' }];
      });
    }
    if (rest === '/history/at' && method === 'GET') {
      const raw = query.get('time') ?? '';
      // An explicit offset or Z is required: a time without a zone is ambiguous.
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) {
        throw new ApiError(400, 'BAD_TIME', 'Give the time as ISO-8601 with an explicit zone, e.g. 2026-10-23T18:05:00+02:00.');
      }
      return guarded(async () => {
        const result = await (await service.history(siteId)).liveAt(new Date(raw));
        return [200, { time: new Date(raw).toISOString(), ...result }];
      });
    }
    // ---- named versions (src/history/names.ts)
    if (rest === '/history/names' && method === 'GET') {
      const rawLimit = query.get('limit');
      const limit = rawLimit === null || rawLimit === '' ? undefined : Number(rawLimit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new ApiError(400, 'BAD_REQUEST', 'The limit must be a positive whole number (at most 200 are returned).');
      const cursor = query.get('cursor');
      if (cursor) releaseOf(cursor);
      return guarded(async () => {
        let page;
        try {
          page = await namesOf(current).page({ cursor: cursor || null, ...(limit !== undefined ? { limit } : {}) });
        } catch (error) {
          if (error instanceof RangeError) throw new ApiError(400, 'BAD_CURSOR', 'The cursor is not a named version any more; reload the named versions.');
          throw error;
        }
        return [200, { ...page, maxNames: NAMES_MAX, maxNameLength: NAME_MAX_LENGTH }];
      });
    }
    const single = /^\/history\/([^/]+)$/.exec(rest);
    if (single && method === 'GET' && single[1] !== 'at' && single[1] !== 'names') {
      const release = releaseOf(decodeURIComponent(single[1] ?? ''));
      return guarded(async () => {
        const entry = await (await service.history(siteId)).entry(release);
        if (!entry) {
          // A named version WAS proven published when it was named (chain membership is append-only):
          // its records are gone or unreadable now, which is not the same as "never published".
          const named = (await namesOf(current).all()).find((v) => v.release === release);
          if (named) throw new ApiError(500, 'HISTORY_UNAVAILABLE', `It was published (${named.liveFrom}, recorded when it was named), but its release record can no longer be read from storage. Its name is kept until you remove it.`);
          throw new ApiError(404, 'HISTORY_NOT_PUBLISHED', 'That release is not a published version of this site.');
        }
        return [200, { entry: (await withLivePages(current, [entry]))[0] }];
      });
    }
    const naming = /^\/history\/([^/]+)\/name(\/remove)?$/.exec(rest);
    if (naming && ((method === 'PUT' && !naming[2]) || (method === 'POST' && naming[2]))) {
      const release = releaseOf(decodeURIComponent(naming[1] ?? ''));
      return guarded(async () => {
        if (!Object.hasOwn(body, 'expectedRevision')) throw new NameProblem(400, 'BAD_REQUEST', 'State the revision you are changing: "expectedRevision" (null when the version has no name).');
        const expected = expectedRevision(body.expectedRevision);
        const names = namesOf(current);
        if (naming[2]) {
          const result = await serial(siteId, () => names.remove({ release, expected }));
          return [200, { release, ...result }];
        }
        const name = validateName(body.name);
        const result = await serial(siteId, () => names.set({ release, name, expected, prove: async () => (await service.history(siteId)).entry(release) }));
        return [200, result];
      });
    }
    // ---- end named versions
    const listing = /^\/history\/([^/]+)\/pages$/.exec(rest);
    if (listing && method === 'GET') {
      const release = releaseOf(decodeURIComponent(listing[1] ?? ''));
      const rawLimit = query.get('limit');
      const limit = rawLimit === null || rawLimit === '' ? HISTORY_PAGES_DEFAULT : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1) throw new ApiError(400, 'BAD_REQUEST', 'The limit must be a positive whole number (at most 200 are returned).');
      return guarded(async () => {
        let pages;
        try {
          pages = await service.pages(siteId, release, { cursor: query.get('cursor'), limit });
        } catch (error) {
          if (error instanceof RangeError) throw new ApiError(400, 'BAD_CURSOR', 'The page cursor does not belong to this list; reload the pages.');
          throw error;
        }
        if (!pages) throw new ApiError(404, 'HISTORY_NOT_PUBLISHED', 'That release is not a published version of this site.');
        return [200, pages];
      });
    }
    const match = /^\/history\/([^/]+)\/(check|open)$/.exec(rest);
    if (match && method === 'POST') {
      const release = releaseOf(decodeURIComponent(match[1] ?? ''));
      if (match[2] === 'check') {
        return guarded(async () => {
          const availability = await service.availability(siteId, release);
          if (!availability) throw new ApiError(404, 'HISTORY_NOT_PUBLISHED', 'That release is not a published version of this site.');
          return [200, availability];
        });
      }
      if (hostProblem) throw new ApiError(422, 'HISTORY_NO_HOST', `This site has no history host: ${hostProblem}`);
      // An explicit path must be openable as given (never silently replaced by `/`); omitted (or null) opens `/`.
      const pagePath = body.path === undefined || body.path === null ? '/' : body.path;
      if (!openablePath(pagePath)) throw new ApiError(400, 'BAD_PATH', 'The page path must start with "/" and use only letters, digits and - . _ ~ /.');
      return guarded(async () => {
        const opened = await service.open({
          site: siteId,
          release,
          adminSession,
          timeZone: typeof body.timeZone === 'string' ? body.timeZone : null,
          path: pagePath,
        });
        if (!opened) throw new ApiError(404, 'HISTORY_NOT_PUBLISHED', 'That release is not a published version of this site.');
        return [200, { url: opened.url, entry: opened.entry, expiresInSeconds: 60 }];
      });
    }
    throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
  }

  return {
    service,
    server,
    port: listenerPort,
    domain: effective,
    api,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

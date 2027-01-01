// @ts-check
// Fixture implementation of the management API
// for UI development and browser
// tests. It is NOT the admin server: no file, Git, bucket, CMS or CDN is
// touched. State lives in memory (start from admin-ui/fixtures/*.json) and
// resets when the process restarts.
//
// It reproduces the behaviour the UI depends on: a sign-in link → cookie session
// (the real server's e-mail link; here `/auth/sign-in?token=…` with the fixture token),
// CSRF header + Origin check on non-GET, no-store/security headers, config
// revision (sha256 of the JSON file bytes), 409 CONFIG_CONFLICT, 422
// FIELD_BOUND / SOURCE_PLUGIN_UNAVAILABLE / field errors, next steps and
// restart requirements, per-source check/sync states and stale results.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FIXTURE_MEDIA_PROCEDURES } from './fixture-media.js';
import { FIXTURE_PAGES_PROCEDURES, FixturePagesError, fixturePages, withFolders } from './fixture-pages.js';
import {
  fixtureCheckStorage,
  fixtureCheckTarget,
  fixtureStorageSummary,
  hiddenStorageSummary,
} from './fixture-storage.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
/** @param {string} name */
const load = (name) => JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8'));

export const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' blob:; frame-src blob:; frame-ancestors 'self'",
};

const SITE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const HOST = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const BOUND_FIELDS = ['id', 'storage.endpoint', 'storage.bucket', 'stateDir'];
const CONFIG_FILE = '/workspace/config/foliwake.config.json';

/** @param {unknown} value */
const sha256 = (value) => `sha256:${createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')}`;
/** @param {any} config */
const fileBytes = (config) => `${JSON.stringify(config, null, 2)}\n`;
/** @param {any} obj @param {string} dotted */
const get = (obj, dotted) => dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

class HttpError extends Error {
  /** @param {number} status @param {string} code @param {string} message @param {Record<string, unknown>} [extra] */
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** The organisation admin of the fixture (no installation authority). */
const ORG_ADMIN_EMAIL = 'admin@example.com';
const ENGINE = 'unreleased (0123abc)';

/** The members of the fixture organisation. */
const FIXTURE_MEMBERS = [
  { account: 'acc_owner', email: 'owner@example.com', name: null, role: 'admin', live: true, sites: null, disabled: false, joinedAt: Date.parse('2026-10-12T09:00:00Z') },
  { account: 'acc_sam', email: 'sam@example.com', name: 'Sam Okafor', role: 'developer', live: false, sites: ['learn'], disabled: false, joinedAt: Date.parse('2026-11-20T09:00:00Z') },
  { account: 'acc_jo', email: 'jo@example.com', name: 'Jo Lindqvist', role: 'author', live: false, sites: null, disabled: false, joinedAt: Date.parse('2026-12-01T09:00:00Z') },
];

/**
 * @param {{ token?: string, env?: Record<string, string>, delayMs?: number, createMode?: boolean }} [options]
 *   env: simulated server environment (name → value). Values are only used to
 *   decide set/missing; they are never returned. Default: fixtures/env.json
 *   names with a placeholder value. createMode: start without a config file
 *   (`foliwake admin --create`).
 */
export function createFixtureApi(options = {}) {
  const token = options.token ?? randomBytes(24).toString('base64url');
  // An organisation admin without installation authority signs in with its own link: like the real admin
  // server, the dashboard then offers only the people screens and the admin API refuses everything else.
  const orgAdminToken = randomBytes(24).toString('base64url');
  const delayMs = options.delayMs ?? 250;
  /** @type {Record<string, string>} */
  const env = options.env ?? Object.fromEntries(load('env.json').set.map((/** @type {string} */ n) => [n, 'fixture-value-never-returned']));
  /** @type {Map<string, { csrf: string, installation?: false }>} */
  const sessions = new Map();
  /** Named versions (FIXTURE, in memory per site). @type {Record<string, Map<string, any>>} */
  const fixtureNames = {};

  /** @type {any} */ let config;
  /** @type {boolean} */ let exists;
  /** @type {Record<string, any>} */ let extras;
  /** @type {any} */ let plugins;

  /** @type {{ id: string, name: string, client: string, createdAt: number, lastUsedAt: number, expiresAt: number }[]} */
  let cliKeys = [];

  function reset() {
    sessions.clear();
    cliKeys = [{ id: 'key_fixture_1', name: 'studio-mini', client: 'foliwake 0.11', createdAt: Date.parse('2026-11-20T10:00:00Z'), lastUsedAt: Date.parse('2026-12-02T16:40:00Z'), expiresAt: Date.parse('2027-03-02T16:40:00Z') }];
    drafts.clear(); // Worker B: fixture setup drafts
    plugins = load('plugins.json');
    exists = !options.createMode;
    config = options.createMode ? { version: 1, listeners: { livePort: 8080, previewPort: 8081 }, cache: { url: 'http://127.0.0.1:8090' }, sites: [] } : load('config.json');
    extras = {};
    for (const site of config.sites) {
      const extra = load(`sites/${site.id}.json`);
      for (const [sourceId, state] of Object.entries(extra.sources ?? {})) {
        const s = /** @type {any} */ (state);
        if (s.check && s.check !== 'never' && s.check.configRevision === 'current') s.check.configRevision = sourceRevision(site, sourceId);
      }
      extras[site.id] = extra;
    }
  }

  const revision = () => (exists ? sha256(fileBytes(config)) : null);

  /** Raw source entries of a site. @param {any} site */
  function rawSources(site) {
    return Array.isArray(site.sources) ? site.sources : [];
  }

  /** @param {any} site @param {string} sourceId */
  function sourceRevision(site, sourceId) {
    const raw = rawSources(site).find((/** @type {any} */ s) => s.id === sourceId);
    return sha256(raw ?? null);
  }

  /** @param {string | undefined} name */
  const cred = (name) => (name ? { env: name, status: env[name] ? 'set' : 'missing' } : null);

  /** @param {string} id */
  function pluginState(id) {
    const p = plugins.plugins.find((/** @type {any} */ x) => x.id === id);
    if (p) return p.status === 'installed' || p.status === 'disabled' ? p.status : 'unavailable';
    return plugins.planned.some((/** @type {any} */ x) => x.id === id) ? 'planned' : 'unavailable';
  }

  /**
   * The site's purge-token variable; with `cache.providers`, the first entry naming one (src/admin/views.ts).
   * @param {any} site
   */
  const purgeTokenEnvOf = (site) =>
    site.cache?.purgeTokenEnv ??
    site.cache?.providers?.find((/** @type {any} */ p) => p.purgeTokenEnv)?.purgeTokenEnv;

  /**
   * The cache entry of one provider in `cache.providers`, or null when the site has no such list.
   * @param {any} site @param {string} provider
   */
  const providerEntry = (site, provider) => {
    if (!Array.isArray(site.cache?.providers)) return null;
    return site.cache.providers.find((/** @type {any} */ p) => p.provider === provider);
  };

  /** @param {any} site */
  const purgesCloudflare = (site) =>
    site.cache?.provider === 'cloudflare' ||
    Boolean(site.cache?.providers?.some((/** @type {any} */ p) => p.provider === 'cloudflare'));

  /**
   * One site's caches, Varnish purge token and Cloudflare settings, as src/admin/cdn.ts reads them from the file.
   * @param {any} site @param {boolean} installationVarnish
   */
  function siteCdnFixture(site, installationVarnish) {
    const hasList = Array.isArray(site.cache?.providers);
    let cf = null;
    if (hasList) cf = providerEntry(site, 'cloudflare');
    else if (site.cache?.provider === 'cloudflare') cf = site.cache;
    const varnishEntry = hasList ? providerEntry(site, 'varnish') : undefined;
    const varnish = hasList ? Boolean(varnishEntry) : !cf && installationVarnish;
    let varnishTokenEnv;
    if (hasList) varnishTokenEnv = varnishEntry?.purgeTokenEnv;
    else if (!cf) varnishTokenEnv = site.cache?.purgeTokenEnv;
    const caches = [];
    if (varnish) caches.push('local-varnish');
    if (cf) caches.push('cloudflare');
    const cloudflare = cf
      ? {
          state: 'configured-not-verified',
          zoneId: cred(cf.zoneIdEnv),
          purgeToken: cred(cf.purgeTokenEnv),
          plan: cf.plan ?? null,
        }
      : { state: 'not-configured' };
    return { caches, varnishToken: cred(varnishTokenEnv), cloudflare };
  }

  /** @param {any} site */
  function siteView(site) {
    const extra = extras[site.id] ?? { resolved: {}, binding: { status: 'unbound' }, restartHints: [], sources: {} };
    const sources = rawSources(site).map((/** @type {any} */ raw) => {
      const state = extra.sources?.[raw.id] ?? { check: 'never', sync: 'never' };
      const credentials = Object.fromEntries(Object.entries(raw.credentials ?? {}).map(([k, v]) => [k, cred(/** @type {string} */ (v))]));
      /** @type {any} */
      const view = {
        id: raw.id,
        plugin: raw.plugin,
        displayName: raw.displayName ?? raw.id,
        owns: raw.owns,
        enabled: raw.enabled !== false,
        // As src/admin/sources.ts: a local Markdown folder is read as the preview is prepared; every other source is fetched into a snapshot.
        mode: raw.plugin === 'local-markdown' ? 'working-folder' : 'snapshot',
        settings: raw.settings ?? {},
        credentials,
        operator: raw.operator ?? null,
        states: { plugin: pluginState(raw.plugin), config: { revision: sourceRevision(site, raw.id) }, check: state.check ?? 'never', sync: state.sync ?? 'never' },
      };
      const why = plugins.plugins.find((/** @type {any} */ x) => x.id === raw.plugin)?.reason ?? plugins.planned.find((/** @type {any} */ x) => x.id === raw.plugin)?.reason;
      if (view.states.plugin !== 'installed' && why) view.states.pluginReason = why;
      return view;
    });
    /** @type {any} */
    const view = {
      id: site.id,
      raw: site,
      resolved: { ...extra.resolved },
      credentials: {
        accessKey: cred(site.storage?.accessKeyEnv),
        secretKey: cred(site.storage?.secretKeyEnv),
        purgeToken: cred(purgeTokenEnvOf(site)),
      },
      previewToken: cred(site.previewTokenEnv),
      // As src/admin/views.ts (the fixture has no generated token files).
      cachePurgeToken: purgeTokenEnvOf(site) ? 'variable' : 'none',
      binding: extra.binding,
      boundFields: extra.binding?.status === 'bound' ? BOUND_FIELDS : ['id'],
      restartHints: extra.restartHints ?? [],
      sources,
    };
    if (extra.problem) view.problem = extra.problem;
    return view;
  }

  /** @param {any} site */
  function summary(site) {
    const extra = extras[site.id];
    if (extra?.problem) return { id: site.id, problem: extra.problem };
    return { id: site.id, liveHosts: site.liveHosts, previewBaseHost: site.previewBaseHost, storageTarget: `${site.storage.endpoint}/${site.storage.bucket}` };
  }

  /** @param {string} id */
  function findSite(id) {
    const site = config.sites.find((/** @type {any} */ s) => s.id === id);
    if (!site) throw new HttpError(404, 'SITE_UNKNOWN', `There is no site "${id}" in this configuration.`);
    return site;
  }

  /**
   * `pages.*` and `channels.changes` over the sample release of a site (fixture-pages.js); a site without
   * one has no pages yet. @param {import('node:http').IncomingMessage} req @param {string} procedure
   * @returns {[number, unknown]}
   */
  function fixturePagesRoute(req, procedure) {
    const input = JSON.parse(new URL(req.url ?? '/', 'http://fixture.invalid').searchParams.get('input') ?? '{}');
    findSite(input.site);
    const sample = fixtureRelease(input.site);
    const release = sample
      ? { pages: sample.view.pages, preview: sample.view.preview.release, live: sample.view.live.release }
      : { pages: [], preview: null, live: null };
    const api = /** @type {Record<string, (input: any) => unknown>} */ (fixturePages(release));
    const method = FIXTURE_PAGES_PROCEDURES[/** @type {keyof typeof FIXTURE_PAGES_PROCEDURES} */ (procedure)];
    try {
      return [200, { result: { data: api[method]?.(input) } }];
    } catch (error) {
      if (error instanceof FixturePagesError) throw new HttpError(error.status, error.code, error.message);
      throw error;
    }
  }

  // ------------------------------------------------------------ validation

  /**
   * Whole-registry validation of a candidate site (the real server uses the
   * CLI loader + plugin validateConfig). @param {any} site @param {string | undefined} editingId
   * @returns {{ fields: Record<string, string>, problems: string[], pluginUnavailable: boolean }}
   */
  function validateSite(site, editingId) {
    /** @type {Record<string, string>} */
    const fields = {};
    /** @type {string[]} */
    const problems = [];
    let pluginUnavailable = false;
    if (!site || typeof site !== 'object') return { fields, problems: ['A site entry is required.'], pluginUnavailable };
    if (!SITE_ID.test(site.id ?? '')) fields.id = 'Use 1–40 lowercase letters, digits and hyphens.';
    const others = config.sites.filter((/** @type {any} */ s) => s.id !== (editingId ?? null));
    if (!editingId && config.sites.some((/** @type {any} */ s) => s.id === site.id)) fields.id = `A site "${site.id}" already exists.`;
    if (!site.code?.root) fields['code.root'] = 'The code folder is required.';
    try {
      new URL(site.storage?.endpoint);
    } catch {
      fields['storage.endpoint'] = 'The endpoint must be a URL.';
    }
    if (!BUCKET.test(site.storage?.bucket ?? '')) fields['storage.bucket'] = 'Invalid bucket name.';
    else if (others.some((/** @type {any} */ s) => s.storage.bucket === site.storage.bucket && s.storage.endpoint === site.storage.endpoint)) fields['storage.bucket'] = 'Another site already uses this bucket.';
    if (!site.stateDir) fields.stateDir = 'The state folder is required.';
    else if (others.some((/** @type {any} */ s) => s.stateDir === site.stateDir)) fields.stateDir = 'Another site already uses this state folder.';
    for (const key of ['accessKeyEnv', 'secretKeyEnv']) {
      const v = site.storage?.[key];
      if (v !== undefined && !ENV_NAME.test(v)) fields[`storage.${key}`] = 'Must be an environment-variable name.';
    }
    if (site.previewTokenEnv !== undefined && !ENV_NAME.test(site.previewTokenEnv)) fields.previewTokenEnv = 'Must be an environment-variable name.';
    if (site.cache?.purgeTokenEnv !== undefined && !ENV_NAME.test(site.cache.purgeTokenEnv)) fields['cache.purgeTokenEnv'] = 'Must be an environment-variable name.';
    const hosts = Array.isArray(site.liveHosts) ? site.liveHosts : [];
    if (hosts.length === 0 || hosts.some((/** @type {string} */ h) => !HOST.test(h))) fields.liveHosts = 'Enter valid live hostnames.';
    if (!HOST.test(site.previewBaseHost ?? '')) fields.previewBaseHost = 'Enter a valid preview hostname.';
    const taken = new Map();
    for (const s of others) for (const h of [...s.liveHosts, s.previewBaseHost]) taken.set(h, s.id);
    const clash = [...hosts, site.previewBaseHost].find((h) => taken.has(h));
    if (clash) problems.push(`Host ${clash} is already used by site ${taken.get(clash)}.`);

    const sources = Array.isArray(site.sources) ? site.sources : [];
    /** @type {string[]} */
    const owned = [];
    for (const source of sources) {
      const base = `sources.${source.id}`;
      const plugin = plugins.plugins.find((/** @type {any} */ p) => p.id === source.plugin);
      const usable = plugin?.status === 'installed';
      if (!usable && source.enabled !== false) {
        fields[`${base}.plugin`] = `Plugin "${source.plugin}" is not installed and compatible on this server; the source cannot be enabled.`;
        pluginUnavailable = true;
      }
      const owns = Array.isArray(source.owns) ? source.owns : [];
      if (owns.length === 0 || owns.some((/** @type {unknown} */ o) => typeof o !== 'string' || !o.replace(/^=/, '').startsWith('/'))) fields[`${base}.owns`] = 'Each owned path must start with / (or =/ for an exact page).';
      else {
        for (const own of owns) {
          const path = own.replace(/^=/, '');
          const overlap = owned.find((o) => o === path || o === '/' || path === '/' || path.startsWith(`${o}/`) || o.startsWith(`${path}/`));
          if (overlap) fields[`${base}.owns`] = `Overlaps with another source's path ${overlap}.`;
        }
        for (const own of owns) owned.push(own.replace(/^=/, ''));
      }
      if (!usable) continue;
      for (const field of plugin.credentialSchema) if (field.required && !source.credentials?.[field.name]) fields[`${base}.credentials.${field.name}`] = 'This credential reference is required.';
      for (const [key, v] of Object.entries(source.credentials ?? {})) if (!ENV_NAME.test(/** @type {string} */ (v))) fields[`${base}.credentials.${key}`] = 'Must be an environment-variable name.';
      const settings = source.settings ?? {};
      for (const key of plugin.configSchema.required ?? []) if (settings[key] === undefined || settings[key] === '') fields[`${base}.settings.${key}`] = 'Required.';
      for (const key of Object.keys(settings)) if (!plugin.configSchema.properties[key]) fields[`${base}.settings.${key}`] = 'Unknown setting.';
      // Semantic rule of the fixture plugin's validateConfig: server-only, so the UI shows a server field error.
      if (plugin.id === 'example-headless-cms' && typeof settings.baseUrl === 'string' && settings.baseUrl.startsWith('http://')) {
        fields[`${base}.settings.baseUrl`] = 'The CMS delivery API must use https.';
      }
      if (plugin.id === 'example-headless-cms' && typeof settings.pageSize === 'number' && (settings.pageSize < 1 || settings.pageSize > 100)) {
        fields[`${base}.settings.pageSize`] = 'Page size must be 1–100.';
      }
    }
    return { fields, problems, pluginUnavailable };
  }

  /** @param {any} before @param {any} after */
  function restartFor(before, after) {
    const changed = (/** @type {string} */ p) => JSON.stringify(get(before, p)) !== JSON.stringify(get(after, p));
    const out = [];
    if (['liveHosts', 'previewBaseHost', 'previewTokenEnv'].some(changed)) out.push({ action: 'Restart serve', reason: 'Hosts or the preview token changed.', command: `pnpm foliwake serve all --config ${CONFIG_FILE}` });
    if (['liveHosts', 'cache.purgeTokenEnv'].some(changed)) out.push({ action: 'Re-run cache:up', reason: 'Live hosts or the purge token changed; regenerate the cache configuration.', command: `pnpm cache:up -- --config ${CONFIG_FILE}` });
    if (['code', 'sources'].some(changed)) out.push({ action: 'Next CLI command', reason: 'Content sources, code folder or repository are read by the next CLI command; nothing restarts.' });
    return out;
  }

  // ------------------------------------------------------------ HTTP

  /** @param {import('node:http').IncomingMessage} req */
  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      /** @type {Buffer[]} */
      const chunks = [];
      req.on('data', (/** @type {Buffer} */ c) => {
        size += c.length;
        if (size > 1_000_000) reject(new HttpError(400, 'BODY_TOO_LARGE', 'Request body too large.'));
        else chunks.push(c);
      });
      req.on('end', () => {
        if (chunks.length === 0) return resolve(undefined);
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new HttpError(400, 'BAD_JSON', 'The request body is not valid JSON.'));
        }
      });
      req.on('error', reject);
    });
  }

  /**
   * What an organisation admin may reach: core's procedures it is allowed (people, the storage summary
   * with its details hidden); the admin API and the owner's storage checks are refused, as on the real server.
   * @param {string} method @param {string} pathname @param {import('node:http').IncomingMessage} req
   * @returns {[number, unknown]}
   */
  function orgAdminRoute(method, pathname, req) {
    const message = "Only the installation's owner may do this.";
    const refused = { code: 'INSTALLATION_REQUIRED', category: 'forbidden', retryable: false, message };
    const answer = (/** @type {unknown} */ data) => /** @type {[number, unknown]} */ ([200, { result: { data } }]);
    const membership = { role: 'admin', live: true, sites: null };
    const org = { id: 'default', name: 'Default', membership };
    if (method === 'GET' && pathname === '/api/rpc/org.list') return answer([org]);
    if (method === 'GET' && pathname === '/api/rpc/org.members.list') return answer(FIXTURE_MEMBERS);
    if (method === 'GET' && pathname === '/api/rpc/org.invitations.list') return answer([]);
    if (method === 'GET' && pathname === '/api/rpc/account.keys.list') return answer([]);
    if (pathname === '/api/rpc/sites.storageSummary' && method === 'GET') {
      const input = JSON.parse(new URL(req.url ?? '/', 'http://fixture.invalid').searchParams.get('input') ?? '{}');
      return [200, { result: { data: hiddenStorageSummary(fixtureStorageSummary(findSite(input.site), env)) } }];
    }
    const forbidden = { error: { message, data: { code: 'FORBIDDEN', coreError: refused } } };
    if (pathname.startsWith('/api/rpc/')) return [403, forbidden];
    const why = 'This part of the dashboard manages the whole installation; this account has no authority over it.';
    throw new HttpError(403, 'INSTALLATION_REQUIRED', why);
  }

  /** @param {import('node:http').IncomingMessage} req */
  function sessionOf(req) {
    const cookie = req.headers.cookie ?? '';
    const match = /(?:^|;\s*)foliwake_admin=([^;]+)/.exec(cookie);
    return match ? sessions.get(match[1] ?? '') ?? null : null;
  }

  /** @param {import('node:http').IncomingMessage} req */
  function hostAllowed(req) {
    const host = req.headers.host ?? '';
    return /^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host);
  }

  const wait = () => new Promise((r) => setTimeout(r, delayMs));

  /** @param {any} site @param {string} what */
  function canned(site, what) {
    const c = load('checks.json')[site.id] ?? {};
    return what.startsWith('source:') ? c.sources?.[what.slice(7)] : c[what];
  }

  /**
   * @param {string} method @param {string} pathname @param {any} body
   * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
   * @returns {Promise<[number, unknown]>}
   */
  async function route(method, pathname, body, req, res) {
    if (pathname === '/api/session' && method === 'GET') {
      const s = sessionOf(req);
      if (!s) return [200, { authenticated: false, signIn: '/auth/sign-in?returnTo=%2F' }];
      const signedIn = { authenticated: true, csrf: s.csrf, engine: ENGINE };
      if (s.installation === false) return [200, { ...signedIn, email: ORG_ADMIN_EMAIL, installation: false }];
      return [200, { ...signedIn, email: 'owner@example.com' }];
    }
    const session = sessionOf(req);
    if (!session) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in first (e-mail link).');
    if (method !== 'GET') {
      const origin = req.headers.origin;
      const own = `http://${req.headers.host}`;
      const sameOrigin = origin ? origin === own : req.headers['sec-fetch-site'] === 'same-origin';
      if (req.headers['x-foliwake-csrf'] !== session.csrf || !sameOrigin) throw new HttpError(403, 'CSRF', 'Missing or invalid CSRF token or origin.');
    }
    if (pathname === '/api/logout' && method === 'POST') {
      for (const [id, s] of sessions) if (s === session) sessions.delete(id);
      res.setHeader('Set-Cookie', 'foliwake_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return [204, undefined];
    }
    if (session.installation === false) return orgAdminRoute(method, pathname, req);
    if (pathname === '/api/engine-updates' && method === 'GET') {
      return [200, { status: { state: 'off' }, notice: null }];
    }
    // ---- Worker B: setup drafts — FIXTURE stubs (in memory; no file, bucket, Git or CMS is touched;
    // checks answer "fixture" results; preview and storage preparation need a real `foliwake admin`).
    if (pathname === '/api/site-id-rules' && method === 'GET') {
      return [200, { pattern: SITE_ID.source, minLength: 1, maxLength: 40, summary: '1 to 40 characters: lowercase letters, digits and hyphens; starts with a letter or digit.', rules: ['1 to 40 characters: lowercase letters a–z, digits 0–9 and hyphens.', 'Starts with a lowercase letter or a digit.', 'Unique in this configuration: the server rejects an ID that another site already uses.', 'Fixed once the site is created (fixture).'] }];
    }
    if (pathname === '/api/drafts' || pathname.startsWith('/api/drafts/')) return draftRoute(method, pathname.slice('/api/drafts'.length), body);
    if (/^\/api\/sites\/[^/]+\/initialize$/.test(pathname) && method === 'POST') throw new HttpError(501, 'NOT_AVAILABLE_IN_FIXTURES', 'Preparing storage needs a real `foliwake admin`.');
    // ---- end Worker B
    if (pathname === '/api/project' && method === 'GET') {
      return [200, { configFile: CONFIG_FILE, revision: revision(), exists, listeners: config.listeners ?? {}, cacheUrl: config.cache?.url ?? 'http://127.0.0.1:8090', sites: config.sites.map(summary) }];
    }
    if (pathname === '/api/plugins' && method === 'GET') return [200, plugins];
    // Core through /api/rpc (tRPC wire). The fixture account has installation authority and no
    // membership; the fixture has no engine, so no operation is recorded.
    if (pathname === '/api/rpc/org.list' && method === 'GET') return [200, { result: { data: [{ id: 'default', name: 'Default', membership: null }] } }];
    // The organisation's people (read-only in the fixture): who is a member, no open invitations.
    if (pathname === '/api/rpc/org.members.list' && method === 'GET') return [200, { result: { data: FIXTURE_MEMBERS } }];
    if (pathname === '/api/rpc/org.invitations.list' && method === 'GET') return [200, { result: { data: [] } }];
    if (pathname === '/api/rpc/sites.list' && method === 'GET') {
      return [200, { result: { data: { sites: config.sites.map((/** @type {{ id: string }} */ s) => ({ id: s.id, org: 'default' })) } } }];
    }
    // The account's signed-in computers (CLI keys), in memory; Sign out removes one.
    if (pathname === '/api/rpc/account.keys.list' && method === 'GET') return [200, { result: { data: cliKeys } }];
    if (pathname === '/api/rpc/account.keys.revoke' && method === 'POST') {
      cliKeys = cliKeys.filter((key) => key.id !== body?.key);
      return [200, { result: { data: null } }];
    }
    if (pathname === '/api/rpc/operations.list' && method === 'GET') {
      const input = JSON.parse(new URL(req.url ?? '/', 'http://fixture.invalid').searchParams.get('input') ?? '{}');
      return [200, { result: { data: { site: findSite(input.site).id, operations: [] } } }];
    }
    const pagesProcedure = /^\/api\/rpc\/([a-z.]+)$/i.exec(pathname)?.[1] ?? '';
    if (pagesProcedure in FIXTURE_PAGES_PROCEDURES && method === 'GET') return fixturePagesRoute(req, pagesProcedure);
    if (pagesProcedure in FIXTURE_MEDIA_PROCEDURES && method === 'GET') {
      const input = JSON.parse(new URL(req.url ?? '/', 'http://fixture.invalid').searchParams.get('input') ?? '{}');
      findSite(input.site);
      return [200, { result: { data: FIXTURE_MEDIA_PROCEDURES[pagesProcedure]?.(input) } }];
    }
    if (pathname === '/api/rpc/sites.resetStoragePlan' && method === 'GET') {
      const input = JSON.parse(new URL(req.url ?? '/', 'http://fixture.invalid').searchParams.get('input') ?? '{}');
      const id = findSite(input.site).id;
      const plan = {
        site: id,
        confirm: id,
        live: { siteRelease: `sr_${'1'.repeat(32)}`, generation: 7, codeRelease: `cd_${'2'.repeat(64)}`, sourceRevision: null },
        preview: null,
        history: { publisherOperations: 12, committedReleases: 7, branchOperations: 0, pageJournal: 40 },
        storage: { kind: 's3', prefix: '', objects: 1234, bytes: 5 * 1024 * 1024, truncated: false },
        storageProblem: null,
        unfinishedOperations: 0,
        code: { rev: '3'.repeat(40), from: 'live' },
        sources: ['content'],
        steps: ['archive-state', 'clear-state', 'clear-storage', 'bind', 'code-prepare', 'sync'],
        resume: null,
      };
      return [200, { result: { data: plan } }];
    }
    // Where a site's releases live and the storage checks (fixture-storage.js: no bucket is touched).
    if (pathname === '/api/rpc/sites.storageSummary' && method === 'GET') {
      const input = JSON.parse(new URL(req.url ?? '/', 'http://fixture.invalid').searchParams.get('input') ?? '{}');
      return [200, { result: { data: fixtureStorageSummary(findSite(input.site), env) } }];
    }
    if (pathname === '/api/rpc/sites.checkStorage' && method === 'POST') {
      return [200, { result: { data: fixtureCheckStorage(findSite(body?.site)) } }];
    }
    if (pathname === '/api/rpc/sites.checkStorageTarget' && method === 'POST') {
      findSite(body?.site);
      return [200, { result: { data: fixtureCheckTarget(body?.target ?? {}, env) } }];
    }
    // The fixture never moved a site's storage: no move to follow (moving needs a real `foliwake admin`).
    if (pathname === '/api/rpc/sites.storageMove' && method === 'GET') {
      const input = JSON.parse(new URL(req.url ?? '/', 'http://fixture.invalid').searchParams.get('input') ?? '{}');
      return [200, { result: { data: { site: findSite(input.site).id, move: null } } }];
    }
    if (pathname === '/api/rpc/sites.resetStorage' && method === 'POST') throw new HttpError(501, 'NOT_AVAILABLE_IN_FIXTURES', 'Resetting storage needs a real `foliwake admin`.');
    if (pathname === '/api/cdn-providers' && method === 'GET') {
      const cdn = load('cdn-providers.json');
      delete cdn._comment;
      for (const p of cdn.providers) if (p.inspection) p.inspection.cacheUrl = config.cache?.url ?? '';
      // Each site's caches and Cloudflare settings, as src/admin/cdn.ts reads them from the file.
      const cloudflare = cdn.providers.find((/** @type {any} */ p) => p.id === 'cloudflare').cloudflare;
      cdn.sites = {};
      const varnishInspection = cdn.providers.find((/** @type {any} */ p) => p.id === 'local-varnish').inspection;
      varnishInspection.purgeTokens = {};
      for (const site of config.sites) {
        const fixture = siteCdnFixture(site, cdn.current !== 'none');
        varnishInspection.purgeTokens[site.id] = fixture.varnishToken;
        cdn.sites[site.id] = { caches: fixture.caches };
        cloudflare.sites[site.id] = fixture.cloudflare;
        if (fixture.cloudflare.state !== 'not-configured') cloudflare.state = 'configured-not-verified';
      }
      return [200, cdn];
    }
    if (pathname === '/api/config/validate' && method === 'POST') {
      if (body?.shared) {
        const f = validateShared(body.shared);
        return [200, { valid: Object.keys(f).length === 0, fields: f, problems: [] }];
      }
      const editing = body?.siteId;
      if (editing) findSite(editing);
      const { fields, problems } = validateSite(body?.site, editing);
      if (editing) {
        const current = findSite(editing);
        const bound = extras[editing]?.binding?.status === 'bound' ? BOUND_FIELDS : ['id'];
        for (const f of bound) if (JSON.stringify(get(current, f)) !== JSON.stringify(get(body.site, f))) fields[f] = 'Bound to this site; it cannot change here.';
      }
      return [200, { valid: Object.keys(fields).length === 0 && problems.length === 0, fields, problems }];
    }
    if (pathname === '/api/sites' && method === 'POST') {
      if ((body?.revision ?? null) !== revision()) throw new HttpError(409, 'CONFIG_CONFLICT', 'The configuration changed since it was loaded. Reload and try again.', { currentRevision: revision() });
      const { fields, problems, pluginUnavailable } = validateSite(body?.site, undefined);
      if (pluginUnavailable) throw new HttpError(422, 'SOURCE_PLUGIN_UNAVAILABLE', 'A source uses a plugin that is not installed and compatible.', { fields });
      if (Object.keys(fields).length || problems.length) throw new HttpError(422, 'CONFIG_INVALID', problems[0] ?? 'The site configuration is not valid.', { fields });
      config.sites.push(body.site);
      extras[body.site.id] = { resolved: { codeRoot: body.site.code.root, stateDir: body.site.stateDir }, binding: { status: 'unbound' }, restartHints: [], sources: {} };
      exists = true;
      return [201, { revision: revision(), nextSteps: [`foliwake init --config ${CONFIG_FILE} --site ${body.site.id} --wait`], restart: [{ action: 'Start or restart serve', reason: 'A new site is served after the live/preview listeners restart.', command: `pnpm foliwake serve all --config ${CONFIG_FILE}` }] }];
    }
    if (pathname === '/api/project/shared' && method === 'PUT') {
      if (body?.revision !== revision()) throw new HttpError(409, 'CONFIG_CONFLICT', 'The configuration changed since it was loaded. Reload and try again.', { currentRevision: revision() });
      const f = validateShared(body);
      if (Object.keys(f).length) throw new HttpError(422, 'CONFIG_INVALID', 'The shared settings are not valid.', { fields: f });
      const before = structuredClone(config);
      config.listeners = { ...config.listeners, ...body.listeners };
      config.cache = { ...config.cache, url: body.cache.url };
      const restart = [];
      if (JSON.stringify(before.listeners) !== JSON.stringify(config.listeners)) restart.push({ action: 'Restart serve', reason: 'Listener ports changed for every site.', command: `pnpm foliwake serve all --config ${CONFIG_FILE}` });
      if (before.cache?.url !== config.cache.url) restart.push({ action: 'Re-run cache:up', reason: 'The cache address changed.', command: `pnpm cache:up -- --config ${CONFIG_FILE}` });
      return [200, { revision: revision(), nextSteps: [], restart, affectedSites: config.sites.map((/** @type {any} */ s) => s.id) }];
    }

    const siteMatch = /^\/api\/sites\/([^/]+)(\/.*)?$/.exec(pathname);
    if (!siteMatch) throw new HttpError(404, 'NOT_FOUND', 'No such API route.');
    const siteId = decodeURIComponent(siteMatch[1] ?? '');
    const rest = siteMatch[2] ?? '';
    const site = findSite(siteId);

    if (rest === '' && method === 'GET') return [200, siteView(site)];
    if (rest === '' && method === 'PUT') {
      if (body?.revision !== revision()) throw new HttpError(409, 'CONFIG_CONFLICT', 'The configuration changed since it was loaded. Reload and try again.', { currentRevision: revision() });
      const candidate = body?.site;
      const bound = extras[siteId]?.binding?.status === 'bound' ? BOUND_FIELDS : ['id'];
      /** @type {Record<string, string>} */
      const boundErrors = {};
      for (const f of bound) if (JSON.stringify(get(site, f)) !== JSON.stringify(get(candidate, f))) boundErrors[f] = 'Bound to this site; it cannot change through the dashboard.';
      if (Object.keys(boundErrors).length) throw new HttpError(422, 'FIELD_BOUND', 'A bound field cannot change for an existing site.', { fields: boundErrors });
      const { fields, problems, pluginUnavailable } = validateSite(candidate, siteId);
      if (pluginUnavailable) throw new HttpError(422, 'SOURCE_PLUGIN_UNAVAILABLE', 'A source uses a plugin that is not installed and compatible.', { fields });
      if (Object.keys(fields).length || problems.length) throw new HttpError(422, 'CONFIG_INVALID', problems[0] ?? 'The site configuration is not valid.', { fields });
      const before = structuredClone(site);
      config.sites[config.sites.indexOf(site)] = candidate;
      if (extras[siteId]?.problem && candidate.code.root !== before.code.root) delete extras[siteId].problem;
      return [200, { revision: revision(), nextSteps: [], restart: restartFor(before, candidate) }];
    }
    if (rest === '/status' && method === 'GET') {
      try {
        return [200, load(`status/${siteId}.json`)];
      } catch {
        return [200, { available: false, reason: 'No release pointers found in the bucket yet.' }];
      }
    }
    // ---- Worker A (pending Worker C): FIXTURE release, page comparison, source links and history pages.
    // Static sample data for UI development and browser tests only; no engine, bucket or provider is read.
    // Preview, publish and history-open stay refused below (they need a real `foliwake admin`).
    const sample = fixtureRelease(siteId);
    if (rest === '/release' && method === 'GET' && sample) return [200, sample.view];
    const compareMatch = /^\/pages\/([^/]+)\/(compare|source-link)$/.exec(rest);
    if (compareMatch && method === 'GET') {
      const pageId = decodeURIComponent(compareMatch[1] ?? '');
      const entry = sample?.content[pageId];
      if (!sample || !entry) throw new HttpError(404, 'PAGE_UNKNOWN', 'That page is not in the preview or on live.');
      if (compareMatch[2] === 'source-link') return [200, { pageId, url: entry.sourceUrl, provider: entry.provider, reason: entry.sourceUrl ? null : 'unsupported-provider' }];
      const query = new URL(req.url ?? '/', 'http://fixture.invalid').searchParams.get('preview');
      if (query !== sample.view.preview.release) throw new HttpError(409, 'PREVIEW_CHANGED', 'The preview changed since it was read.', { currentRelease: sample.view.preview.release });
      const side = (/** @type {any} */ s, /** @type {string} */ release) => (s ? { release, path: s.path, title: s.title, description: null, text: s.text, truncated: false, bytes: Buffer.byteLength(s.text) } : null);
      const preview = side(entry.preview, sample.view.preview.release);
      const live = side(entry.live, sample.view.live.release);
      return [200, { pageId, preview, live, same: Boolean(preview && live && preview.text === live.text && preview.title === live.title) }];
    }
    if (rest === '/history' && method === 'GET' && sample) {
      return [200, { entries: sample.history, next: null, head: sample.history[0]?.release ?? null, domain: 'history.example', browsable: true, problem: null, incomplete: null, availability: 'not_checked' }];
    }
    const historyPagesMatch = /^\/history\/([^/]+)\/pages$/.exec(rest);
    if (historyPagesMatch && method === 'GET' && sample) {
      const release = decodeURIComponent(historyPagesMatch[1] ?? '');
      const list = sample.historyPages[release];
      if (!list) throw new HttpError(404, 'HISTORY_NOT_PUBLISHED', 'That release is not a published version of this site.');
      return [200, { entries: list, next: null, total: list.length, hasRoot: list.some((/** @type {any} */ p) => p.path === '/') }];
    }
    // ---- named versions (FIXTURE): labels kept in this process's memory only, per site; same contract as src/history/names.ts.
    if (sample && (rest === '/history/names' || /^\/history\/[^/]+(\/name(\/remove)?)?$/.test(rest))) {
      const names = (fixtureNames[siteId] ??= new Map());
      const list = () => [...names.values()].sort((a, b) => Date.parse(b.liveFrom) - Date.parse(a.liveFrom));
      if (rest === '/history/names' && method === 'GET') return [200, { versions: list(), next: null, total: names.size, maxNames: 1000, maxNameLength: 120 }];
      const m = /^\/history\/([^/]+)(\/name(\/remove)?)?$/.exec(rest);
      const release = decodeURIComponent(m?.[1] ?? '');
      const entry = sample.history.find((/** @type {any} */ e) => e.release === release);
      if (!m?.[2] && method === 'GET') {
        if (!entry) throw new HttpError(404, 'HISTORY_NOT_PUBLISHED', 'That release is not a published version of this site.');
        return [200, { entry }];
      }
      const current = names.get(release) ?? null;
      const expected = body?.expectedRevision;
      if (expected === undefined) throw new HttpError(400, 'BAD_REQUEST', 'State the revision you are changing: "expectedRevision".');
      if ((current?.revision ?? null) !== expected) throw new HttpError(409, 'NAME_CONFLICT', 'This version’s name was changed meanwhile.', { currentRevision: current?.revision ?? null, current });
      if (m?.[3] && method === 'POST') {
        names.delete(release);
        return [200, { release, removed: true }];
      }
      if (m?.[2] && !m[3] && method === 'PUT') {
        if (!entry) throw new HttpError(404, 'HISTORY_NOT_PUBLISHED', 'That release is not a published version of this site.');
        const name = typeof body?.name === 'string' ? body.name.normalize('NFC').trim() : '';
        if (!name || [...name].length > 120 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name)) throw new HttpError(400, 'NAME_INVALID', 'Enter a name of at most 120 characters on one line.', { fields: { name: 'Enter a name of at most 120 characters on one line.' } });
        const version = { release, name, revision: `nv_${randomBytes(12).toString('hex')}`, namedAt: new Date().toISOString(), liveFrom: current?.liveFrom ?? entry.liveFrom, timeQuality: entry.timeQuality, event: entry.event };
        names.set(release, version);
        return [200, { version, changed: true }];
      }
    }
    // ---- end named versions
    if (/^\/history\/[^/]+\/(open|check)$/.test(rest) && method === 'POST' && sample) {
      throw new HttpError(501, 'NOT_AVAILABLE_IN_FIXTURES', 'Browsing a published version needs a real `foliwake admin` with website history.');
    }
    // Pages path strip: FIXTURE pending edits (no source is read). `?force=1` answers the same with a new time.
    if (rest === '/refs' && method === 'GET') return [200, fixtureRefs(siteId)];
    if (rest === '/pending' && method === 'GET') return [200, fixturePending(siteId, rawSources(site))];
    // The fixture API has no engine — no operations, no release state, sync/preview/publish refused.
    if (rest === '/operations' && method === 'GET') return [200, { operations: [] }];
    if (rest === '/operation-details' && method === 'GET') {
      const nothing = { approval: null, lastCleaning: null, due: null, startsAt: null, problem: null };
      return [200, { keepDays: { value: 90, from: 'default' }, ...nothing, basis: 'fixture', decision: null }];
    }
    if (rest === '/release' && method === 'GET') return [200, { available: false, reason: 'The fixture API has no publication storage.', selections: {} }];
    // ---- Worker C: compare, source links, history pages — FIXTURE data only (no bucket, no source is read).
    const fixturePage = /^\/pages\/([^/]+)\/(compare|source-link)$/.exec(rest);
    if (fixturePage && method === 'GET') {
      const pageId = decodeURIComponent(fixturePage[1] ?? '');
      if (fixturePage[2] === 'source-link') {
        return [200, { pageId, url: null, provider: null, reason: 'unsupported-provider' }];
      }
      const fixtureSide = (/** @type {string} */ release, /** @type {string} */ text) => ({ release, path: `/${pageId}`, title: `Fixture page ${pageId}`, description: null, text, truncated: false, bytes: Buffer.byteLength(text) });
      return [200, {
        pageId,
        preview: fixtureSide('sr_fixture0000000000000000000000002', `[fixture] Prepared text of ${pageId}.\n\nA changed second paragraph.`),
        live: fixtureSide('sr_fixture0000000000000000000000001', `[fixture] Prepared text of ${pageId}.\n\nThe published second paragraph.`),
        same: false,
      }];
    }
    if (/^\/history\/[^/]+\/pages$/.test(rest) && method === 'GET') {
      return [200, { entries: [{ path: '/about', title: '[fixture] About', openable: true }, { path: '/help', title: '[fixture] Help', openable: true }], next: null, total: 2, hasRoot: false }];
    }
    // ---- end Worker C
    if ((/^\/sources\/[^/]+\/sync$/.test(rest) || rest === '/preview' || rest === '/publish') && method === 'POST') {
      throw new HttpError(501, 'NOT_AVAILABLE_IN_FIXTURES', 'Sync, preview and publish need a real `foliwake admin`.');
    }
    const checkKinds = 'repository|storage-access|storage-write|cdn-cloudflare';
    const checkMatch = new RegExp(`^/(?:sources/([^/]+)/check|checks/(${checkKinds}))$`).exec(rest);
    if (checkMatch && method === 'POST') {
      if (extras[siteId]?.problem) throw new HttpError(422, 'SITE_UNRESOLVED', `The site configuration could not be resolved: ${extras[siteId].problem.message}.`);
      await wait();
      const sourceId = checkMatch[1] ? decodeURIComponent(checkMatch[1]) : null;
      const what = sourceId ? `source:${sourceId}` : /** @type {string} */ (checkMatch[2]);
      if (what === 'cdn-cloudflare' && !purgesCloudflare(site)) {
        const message = `Site "${siteId}" purges no Cloudflare cache: there is nothing to check.`;
        throw new HttpError(422, 'CDN_NOT_CONFIGURED', message);
      }
      if (sourceId) {
        const raw = rawSources(site).find((/** @type {any} */ s) => s.id === sourceId);
        if (!raw) throw new HttpError(404, 'SOURCE_UNKNOWN', `There is no source "${sourceId}" in site ${siteId}.`);
        if (pluginState(raw.plugin) !== 'installed') throw new HttpError(422, 'SOURCE_PLUGIN_UNAVAILABLE', `Plugin "${raw.plugin}" is not installed and compatible; the source cannot be checked.`);
      }
      const base = canned(site, what) ?? { ok: true, target: siteId, message: 'Check passed (fixture default).', ...(what === 'storage-write' ? { cleanup: 'complete' } : {}) };
      const checkedAt = new Date().toISOString();
      const rev = sourceId ? sourceRevision(site, sourceId) : revision();
      const result = { ...base, checkedAt, revision: rev };
      if (what === 'storage-write') result.prefix = `_probe/admin-${randomBytes(4).toString('hex')}/`;
      if (sourceId) {
        extras[siteId].sources ??= {};
        extras[siteId].sources[sourceId] ??= { sync: 'never' };
        extras[siteId].sources[sourceId].check = { ok: result.ok, at: checkedAt, target: result.target, configRevision: rev, message: result.message };
      }
      return [200, result];
    }
    throw new HttpError(404, 'NOT_FOUND', 'No such API route.');
  }

  // ---- Worker B: FIXTURE setup drafts (the real ones: src/admin/drafts.ts)
  /** @type {Map<string, any>} */
  const drafts = new Map();
  const STAGE_KEYS = { website: ['id', 'liveHosts', 'previewBaseHost', 'previewTokenEnv'], content: ['sources'], frontend: ['code'], hosting: ['storage', 'stateDir', 'cache'] };
  /** @param {any} d */
  const draftRevision = (d) => sha256({ ...d, revision: undefined });
  /** @param {any} d */
  const draftView = (d) => ({ ...structuredClone(d), revision: draftRevision(d) });
  /** @param {string} id */
  function findDraft(id) {
    const d = drafts.get(id);
    if (!d) throw new HttpError(404, 'DRAFT_UNKNOWN', `There is no setup draft "${id}" (fixture).`);
    return d;
  }
  /** @param {any} site */
  function draftSecrets(site) {
    /** @type {Record<string, string>} */
    const fields = {};
    const ref = (/** @type {any} */ v, /** @type {string} */ f) => {
      if (v !== undefined && v !== '' && !ENV_NAME.test(v)) fields[f] = 'Enter the NAME of an environment variable, never a secret value. Nothing was saved.';
    };
    ref(site?.storage?.accessKeyEnv, 'storage.accessKeyEnv');
    ref(site?.storage?.secretKeyEnv, 'storage.secretKeyEnv');
    ref(site?.previewTokenEnv, 'previewTokenEnv');
    ref(site?.cache?.purgeTokenEnv, 'cache.purgeTokenEnv');
    for (const s of site?.sources ?? []) for (const [k, v] of Object.entries(s.credentials ?? {})) ref(v, `sources.${s.id}.credentials.${k}`);
    if (Object.keys(fields).length) throw new HttpError(422, 'DRAFT_INVALID', Object.values(fields)[0] ?? 'Invalid.', { fields });
  }
  /** @param {any} d @param {string} key */
  function connection(d, key) {
    if (key === 'repository') return sha256([d.site.code?.root ?? null, d.site.code?.repository ?? null]);
    if (key === 'storage-access') return sha256([d.site.id ?? null, d.site.storage ?? null, d.site.stateDir ?? null]);
    const s = (d.site.sources ?? []).find((/** @type {any} */ x) => x.id === key.slice(7));
    return sha256(s ? [s.plugin, s.settings ?? null, s.credentials ?? null] : null);
  }
  /** @param {string} method @param {string} rest @param {any} body @returns {Promise<[number, unknown]>} */
  async function draftRoute(method, rest, body) {
    const now = new Date().toISOString();
    if (rest === '' && method === 'GET') return [200, { drafts: [...drafts.values()].map((d) => ({ id: d.id, name: d.name, stage: d.stage, createdAt: d.createdAt, updatedAt: d.updatedAt, revision: draftRevision(d), siteId: d.site.id ?? null, finalized: d.finalized, operation: null, lastOperation: d.lastOperation })) }];
    if (rest === '' && method === 'POST') {
      draftSecrets(body?.site);
      const d = { schema: 'admin-setup-draft/1', id: `dr_${randomBytes(16).toString('hex')}`, createdAt: now, updatedAt: now, name: String(body?.name ?? ''), stage: body?.stage ?? 'website', site: structuredClone(body?.site ?? {}), checks: {}, operation: null, lastOperation: null, finalized: null, storage: null };
      drafts.set(d.id, d);
      return [201, draftView(d)];
    }
    const m = /^\/([^/]+)(\/.*)?$/.exec(rest);
    if (!m) throw new HttpError(404, 'NOT_FOUND', 'No such API route.');
    const d = findDraft(decodeURIComponent(m[1] ?? ''));
    const sub = m[2] ?? '';
    if (sub === '' && method === 'GET') return [200, draftView(d)];
    if (sub === '' && method === 'PUT') {
      if (body?.revision !== draftRevision(d)) throw new HttpError(409, 'DRAFT_CONFLICT', 'This setup draft changed since this page loaded it (fixture).', { currentRevision: draftRevision(d) });
      if (body.site !== undefined) {
        draftSecrets(body.site);
        if (d.finalized && JSON.stringify(body.site) !== JSON.stringify(d.site)) throw new HttpError(409, 'DRAFT_FINALIZED', 'This setup already created its site.');
        d.site = structuredClone(body.site);
        for (const [key, c] of Object.entries(d.checks)) if (/** @type {any} */ (c).settingsDigest !== connection(d, key)) delete d.checks[key];
      }
      if (body.name !== undefined) d.name = String(body.name);
      if (body.stage !== undefined) d.stage = body.stage;
      d.updatedAt = now;
      return [200, draftView(d)];
    }
    if (method !== 'POST') throw new HttpError(404, 'NOT_FOUND', 'No such API route.');
    if (sub === '/discard' || sub === '/complete') {
      drafts.delete(d.id);
      return [200, { id: d.id, state: sub === '/discard' ? 'discarded' : 'completed', siteId: d.finalized?.siteId ?? null }];
    }
    if (sub === '/validate') {
      const stages = body?.stage && body.stage !== 'all' && body.stage !== 'preview' ? [body.stage] : Object.keys(STAGE_KEYS);
      const { fields, problems } = validateSite({ ...d.site }, undefined);
      /** @type {Record<string, string>} */
      const own = {};
      for (const [f, msg] of Object.entries(fields)) if (stages.some((s) => /** @type {Record<string, string[]>} */ (STAGE_KEYS)[s]?.some((k) => f === k || f.startsWith(`${k}.`)))) own[f] = msg;
      return [200, { valid: Object.keys(own).length === 0, fields: own, problems: stages.length > 1 ? problems : [] }];
    }
    const check = /^\/checks\/(?:source\/([^/]+)|(repository|storage-access))$/.exec(sub);
    if (check) {
      await wait();
      const key = check[1] ? `source:${decodeURIComponent(check[1])}` : /** @type {string} */ (check[2]);
      const result = { ok: true, checkedAt: now, settingsDigest: connection(d, key), message: 'Check passed (fixture: nothing was contacted).', target: 'fixture' };
      d.checks[key] = result;
      d.lastOperation = { kind: `check:${key}`, startedAt: now, finishedAt: now, outcome: 'succeeded', code: null, message: result.message };
      return [200, { check: { ...result, stale: false }, draft: draftView(d) }];
    }
    if (sub === '/finalize') {
      if (d.finalized) return [200, { draft: draftView(d), result: d.finalized, repeated: true }];
      if (body?.revision !== draftRevision(d)) throw new HttpError(409, 'DRAFT_CONFLICT', 'This setup draft changed since this page loaded it (fixture).', { currentRevision: draftRevision(d) });
      if ((body?.configRevision ?? null) !== revision()) throw new HttpError(409, 'CONFIG_CONFLICT', 'The configuration changed since it was loaded. Reload and try again.', { currentRevision: revision() });
      const { fields, problems } = validateSite(d.site, undefined);
      if (Object.keys(fields).length || problems.length) throw new HttpError(422, 'CONFIG_INVALID', problems[0] ?? Object.values(fields)[0] ?? 'The site configuration is not valid.', { fields });
      config.sites.push(structuredClone(d.site));
      extras[d.site.id] = { resolved: { codeRoot: d.site.code.root, stateDir: d.site.stateDir }, binding: { status: 'unbound' }, restartHints: [], sources: {} };
      exists = true;
      d.finalized = { siteId: d.site.id, configRevision: revision(), at: now, nextSteps: [] };
      d.stage = 'preview';
      return [200, { draft: draftView(d), result: { ...d.finalized, restart: [{ action: 'Start or restart serve', reason: 'A new site is served after the live/preview listeners restart.', command: `pnpm foliwake serve all --config ${CONFIG_FILE}` }] }, repeated: false }];
    }
    if (sub === '/preview') throw new HttpError(501, 'NOT_AVAILABLE_IN_FIXTURES', 'Preparing a preview needs a real `foliwake admin`.');
    throw new HttpError(404, 'NOT_FOUND', 'No such API route.');
  }
  // ---- end Worker B

  /** @param {any} shared */
  function validateShared(shared) {
    /** @type {Record<string, string>} */
    const f = {};
    const port = (/** @type {unknown} */ v) => Number.isInteger(v) && /** @type {number} */ (v) >= 1 && /** @type {number} */ (v) <= 65535;
    if (!port(shared?.listeners?.livePort)) f['listeners.livePort'] = 'Invalid port.';
    if (!port(shared?.listeners?.previewPort)) f['listeners.previewPort'] = 'Invalid port.';
    if (shared?.listeners?.livePort === shared?.listeners?.previewPort) f['listeners.previewPort'] = 'Live and preview need different ports.';
    if ([8090, 8099].includes(shared?.listeners?.livePort)) f['listeners.livePort'] = 'This port is used by another Foliwake listener.';
    try {
      new URL(shared?.cache?.url);
    } catch {
      f['cache.url'] = 'The cache address must be a URL.';
    }
    return f;
  }

  /**
   * Connect-style middleware: handles /api/*, passes everything else on.
   * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @param {() => void} next
   */
  async function middleware(req, res, next) {
    const url = new URL(req.url ?? '/', 'http://fixture.invalid');
    // The fixture's stand-in for following an e-mail sign-in link: the fixture token signs in.
    if (url.pathname === '/auth/sign-in' && req.method === 'GET') {
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      const given = Buffer.from(url.searchParams.get('token') ?? '');
      const matches = (/** @type {string} */ known) =>
        given.length === known.length && timingSafeEqual(given, Buffer.from(known));
      const orgAdmin = matches(orgAdminToken);
      if (!orgAdmin && !matches(token)) {
        res.statusCode = 401;
        return void res.end('This sign-in link is not valid.');
      }
      const id = randomBytes(24).toString('base64url');
      const csrf = randomBytes(24).toString('base64url');
      sessions.set(id, orgAdmin ? { csrf, installation: false } : { csrf });
      res.setHeader('Set-Cookie', `foliwake_admin=${id}; HttpOnly; SameSite=Strict; Path=/`);
      res.statusCode = 302;
      res.setHeader('Location', '/');
      return void res.end();
    }
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/api') return next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    try {
      if (!hostAllowed(req)) throw new HttpError(421, 'HOST_REJECTED', 'This host name is not allowed.');
      const body = req.method === 'GET' ? undefined : await readJson(req);
      const [status, payload] = await route(req.method ?? 'GET', url.pathname, body, req, res);
      res.statusCode = status;
      if (payload === undefined) return void res.end();
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(payload));
    } catch (error) {
      const e = error instanceof HttpError ? error : new HttpError(500, 'INTERNAL', 'Unexpected fixture error.');
      if (!(error instanceof HttpError)) console.error(error);
      res.statusCode = e.status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      const { fields, ...extra } = /** @type {any} */ (e.extra);
      res.end(JSON.stringify({ error: { code: e.code, message: e.message, ...(fields && Object.keys(fields).length ? { fields } : {}), ...extra } }));
    }
  }

  reset();
  return { token, orgAdminToken, middleware, reset, get revision() { return revision(); } };
}

/**
 * FIXTURE pending edits (GET …/pending, src/admin/pending.ts): learn's first snapshot source has three
 * edits waiting (one of them of a page in the preview), its CMS none, its local folder cannot be checked.
 * @param {string} siteId
 * @param {any[]} sources
 */
function fixturePending(siteId, sources) {
  const now = new Date().toISOString();
  const ago = (/** @type {number} */ minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const none = { changed: 0, new: 0, removed: 0, unknown: 0 };
  const first = sources.find((s) => s.enabled !== false && s.plugin !== 'local-markdown');
  const answer = (/** @type {any} */ source) => {
    const base = { source: source.id, checkedAt: now, retryAfterMs: null, code: null, reason: null, counts: none, changes: [] };
    if (source.plugin === 'local-markdown') return { ...base, status: 'unsupported', code: 'WORKING_FOLDER', reason: 'a local folder is read when the preview is prepared' };
    if (siteId === 'learn' && source === first) {
      return {
        ...base,
        status: 'ok',
        counts: { changed: 2, new: 1, removed: 0, unknown: 0 },
        changes: [
          { nativeId: 'doc-roundabouts', pageId: 'roundabouts', path: 'lessons/roundabouts', kind: 'changed', modifiedAt: ago(4), modifiedBy: { name: 'Anna' } },
          { nativeId: 'doc-hours', pageId: 'opening-hours', path: 'help/opening-hours', kind: 'changed', modifiedAt: ago(9), modifiedBy: { name: 'Anna' } },
          { nativeId: 'doc-new', pageId: null, path: 'lessons/overtaking', kind: 'new', modifiedAt: ago(15), modifiedBy: { name: 'Giorgi' } },
        ],
      };
    }
    return { ...base, status: 'ok' };
  };
  return { site: siteId, checkedAt: now, sources: sources.filter((s) => s.enabled !== false).map(answer) };
}

/**
 * Where the fixture's preview and live are (GET …/refs, src/admin/site-refs.ts): they never move.
 * @param {string} siteId
 */
function fixtureRefs(siteId) {
  const isLearn = siteId === 'learn';
  const preview = isLearn ? 'sr_fixture_preview_0007' : null;
  const live = isLearn ? 'sr_fixture_live_0002' : null;
  return { refs: { preview, live }, selected: {} };
}

// ---- Worker A (pending Worker C): FIXTURE sample release of the fixture site "learn" (UI development and
// browser tests only). Times are relative to now so "prepared today" reads naturally. Not engine data.
/** @param {string} siteId */
function fixtureRelease(siteId) {
  if (siteId !== 'learn') return null;
  const ago = (/** @type {number} */ minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  // "Prepared today" must stay true just after midnight too: a same-day time is never earlier than today's 00:00 (local time, as the UI formats it).
  const todayAgo = (/** @type {number} */ minutes) => {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    return new Date(Math.max(Date.now() - minutes * 60_000, midnight.getTime())).toISOString();
  };
  const previewBase = 'https://preview.example.com';
  const liveBase = 'https://learn.example.com';
  /** @type {Array<[string, string, string | null, string | null, string | null, any, any, string | null]>} */
  const rows = [
    // pageId, source, preview path, live path, state, preview side, live side, source URL
    ['roundabouts', 'lessons', '/lessons/roundabouts', '/lessons/roundabouts', 'changed', { title: 'Roundabouts', text: 'Give way to traffic already on the roundabout.\nSignal left as you pass the exit before the one you want.\nNew: a short section on mini-roundabouts.' }, { title: 'Roundabouts and lanes', text: 'Give way to traffic already on the roundabout.\nSignal left as you pass the exit before the one you want.' }, null],
    ['night-driving', 'lessons', '/lessons/night-driving', null, 'new', { title: 'Driving at night', text: 'Use dipped headlights from sunset.\nKeep your windscreen clean on the inside too.' }, null, null],
    ['signals', 'lessons', '/lessons/signals', '/lessons/lights', 'moved', { title: 'Traffic signals', text: 'Red means stop. Amber means stop unless it is unsafe to do so.' }, { title: 'Traffic signals', text: 'Red means stop. Amber means stop unless it is unsafe to do so.' }, null],
    ['parking', 'lessons', '/lessons/parking', '/lessons/parking', 'same', { title: 'Parking on a slope', text: 'Turn the wheels towards the kerb when facing downhill.' }, { title: 'Parking on a slope', text: 'Turn the wheels towards the kerb when facing downhill.' }, null],
    ['opening-hours', 'help', '/help/opening-hours', '/help/opening-hours', 'changed', { title: 'Opening hours', text: 'Monday to Friday, 08:00–18:00.\nSaturday, 09:00–13:00.' }, { title: 'Opening hours', text: 'Monday to Friday, 08:00–17:00.' }, 'https://cms.example.com/entries/opening-hours'],
    ['contact', 'help', '/help/contact', '/help/contact', 'same', { title: 'Contact us', text: 'Write to the help desk; we answer within two working days.' }, { title: 'Contact us', text: 'Write to the help desk; we answer within two working days.' }, 'https://cms.example.com/entries/contact'],
    ['old-quiz', 'lessons', null, '/lessons/old-quiz', 'live-only', null, { title: 'Old quiz', text: 'An earlier practice quiz.' }, null],
  ];
  /** @type {Record<string, any>} */
  const content = {};
  const listed = rows.map(([pageId, source, previewPath, livePath, state, preview, live, sourceUrl]) => {
    content[pageId] = { preview: preview && { ...preview, path: previewPath }, live: live && { ...live, path: livePath }, sourceUrl, provider: source === 'help' ? 'example-headless-cms' : 'local-markdown' };
    const path = previewPath ?? livePath ?? '/';
    return {
      pageId,
      title: (preview ?? live)?.title ?? null,
      path,
      previewPath,
      livePath,
      state,
      selectable: state === 'changed' || state === 'new' || state === 'moved',
      source,
      previewed: state === 'live-only' ? null : true,
      links: { preview: previewPath ? `${previewBase}${previewPath}` : null, live: livePath ? `${liveBase}${livePath}` : null },
      problem: null,
    };
  });
  const pages = withFolders(listed);
  const links = { mode: 'public-not-verified', preview: { base: previewBase, origin: 'explicit', missing: null }, live: { base: liveBase, origin: 'explicit', missing: null }, previewPasswordConfigured: true };
  const view = {
    available: true,
    live: { release: 'sr_fixture_live_0002', generation: 2, at: ago(60 * 26), code: 'cd_fixture_9d31c6e', pages: 6 },
    preview: { release: 'sr_fixture_preview_0007', generation: 7, at: todayAgo(42), previewed: null, inputs: {}, current: true, code: 'cd_fixture_9d31c6e', codeCurrent: true, liveChangedSince: false },
    pages,
    leftOut: [],
    selections: {},
    expect: { preview: 'sr_fixture_preview_0007', sources: {} },
    lastAttempt: { at: todayAgo(42), outcome: 'succeeded', step: null, code: null, message: 'Preview prepared.', release: 'sr_fixture_preview_0007', origin: 'dashboard' },
    blocked: [],
    dataUpdated: [],
    links,
  };
  const entry = (/** @type {string} */ release, /** @type {string} */ liveFrom, /** @type {string | null} */ liveUntil, /** @type {string} */ event, /** @type {string[]} */ changed, /** @type {boolean} */ current) => ({
    release,
    site: siteId,
    contentRelease: `${release}_content`,
    codeRelease: 'cd_fixture_9d31c6e',
    event,
    pages: changed,
    rollbackTo: null,
    liveFrom,
    timeQuality: event === 'init' ? 'approximate' : 'exact',
    liveUntil,
    requestedBy: null,
    generation: null,
    current,
  });
  const history = [
    entry('sr_fixture_live_0002', ago(60 * 26), null, 'content_publish', ['roundabouts', 'contact'], true),
    entry('sr_fixture_live_0001', ago(60 * 24 * 9), ago(60 * 26), 'content_publish', ['roundabouts', 'parking'], false),
    entry('sr_fixture_live_0000', ago(60 * 24 * 30), ago(60 * 24 * 9), 'init', [], false),
  ];
  /** @type {Record<string, Array<{ path: string, title: string | null, openable: boolean }>>} */
  const historyPages = {
    sr_fixture_live_0002: [
      { path: '/', title: 'Driving lessons', openable: true },
      { path: '/help/contact', title: 'Contact us', openable: true },
      { path: '/lessons/lights', title: 'Traffic signals', openable: true },
      { path: '/lessons/roundabouts', title: 'Roundabouts and lanes', openable: true },
    ],
    // An older version without a start page: the UI starts at its first page that can be opened.
    sr_fixture_live_0001: [
      { path: '/lessons/parking', title: 'Parking on a slope', openable: true },
      { path: '/lessons/roundabouts', title: 'Roundabouts', openable: true },
      { path: '/lessons/weird path', title: 'Unsafe address', openable: false },
    ],
    sr_fixture_live_0000: [],
  };
  return { view, content, history, historyPages };
}

// The conformance kit's seams (conformance.ts): a registry of one plugin, the fixture fetch seam, session access and
// a fresh site per test.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parsePack } from '../content/pack.js';
import { HostLedger, hostFamily, parseRetryAfter } from './acquisition/ledger.js';
import { type RateLimitContexts, reportRateLimit } from './approved-fetch.js';
import { resolveSources } from './config.js';
import { syncSource, type SyncOptions, type SyncResult } from './coordinator.js';
import type { FetchInit, OperationContext } from './plugin-api.js';
import { type PluginRegistry, type RegisteredPlugin } from './registry.js';
import { type SourceSite } from './snapshots.js';

import type { ConformancePlugin, Fixtures } from './conformance.js';

/** A registry with exactly this plugin (what the engine needs of one). */
export function soloRegistry(plugin: ConformancePlugin): PluginRegistry {
  const registered: RegisteredPlugin = { ...plugin, apiVersion: 1, package: null, bundled: false, origin: 'package' };
  const plugins = new Map([[plugin.id, registered]]);
  return {
    file: null,
    apiVersion: 1,
    plugins,
    planned: [],
    disabled: [],
    unavailable: [],
    problems: [],
    get: (id) => plugins.get(id) ?? null,
    plannedEntry: () => null,
    disabledEntry: () => null,
    stateOf: (id) => (plugins.has(id) ? 'installed' : 'unregistered'),
    unavailableReason: (id) => (plugins.has(id) ? null : `plugin "${id}" is not registered`),
  };
}

export function baseOperationContext(
  fetch?: Fixtures['fetch'],
  logger: OperationContext['logger'] = { info() {}, warn() {} },
  repository?: (op: { signal: AbortSignal; deadline: number }) => OperationContext['repository'],
): OperationContext {
  const signal = new AbortController().signal;
  const deadline = Date.now() + 60_000;
  return {
    ...(repository ? { repository: repository({ signal, deadline }) } : {}),
    signal,
    deadline,
    limits: { maxItems: 1000, maxPageBytes: 1024 * 1024, maxMediaBytes: 20 * 1024 * 1024, maxRequests: 1000 },
    scratchDir: os.tmpdir(),
    fetch:
      fetch ??
      (async () => {
        throw new Error('the conformance kit offers no network to direct session calls');
      }),
    logger,
  };
}

export const SESSION_CALLS = ['checkConnection', 'beginScan', 'listItems', 'readPage', 'readMedia'];

// The plugin with `fetch` in place of op.fetch in every session call (Fixtures.fetch; kit only).
/**
 * The kit's fetch seam for one session (C-5a): the fixture fetch, plus an
 * `op.reportRateLimit` with the engine's own rules — a report is accepted
 * only for a Response this seam's fetch returned in this session (any other
 * is refused with a TypeError), with the same validation, scope and
 * block-merging (a test ledger of the session); a block in force makes the
 * seam's fetch throw SOURCE_RATE_LIMITED with retryAfterMs, like op.fetch.
 */
export function fixtureSeam(
  fetch: NonNullable<Fixtures['fetch']>,
  credentialValues: readonly string[],
): Pick<OperationContext, 'fetch' | 'reportRateLimit'> {
  const ledger = new HostLedger({ dir: null });
  const principal = ledger.principal(credentialValues);
  const contexts: RateLimitContexts = new WeakMap();
  const seamFetch = async (url: string, init?: FetchInit): Promise<Response> => {
    let family = 'host:fixture';
    try {
      const u = new URL(url);
      family = hostFamily(u.hostname, u.port);
    } catch {
      // the fixture decides what an invalid URL means
    }
    const headers = init?.headers ?? {};
    const credentialed =
      Object.keys(headers).some((h) => ['authorization', 'proxy-authorization', 'cookie'].includes(h.toLowerCase())) ||
      credentialValues.some(
        (v) => v.length >= 3 && (String(url).includes(v) || Object.values(headers).some((x) => String(x).includes(v))),
      );
    const key = credentialed ? principal : 'anon';
    const block = ledger.blocked(family, key);
    if (block)
      throw Object.assign(new Error(`the host's rate limit is in force (${family}); retry later`), {
        code: 'SOURCE_RATE_LIMITED',
        retryAfterMs: block.retryAfterMs,
      });
    const response = await fetch(url, init);
    if (response instanceof Response)
      contexts.set(response, {
        family,
        principal: key,
        serverMs: parseRetryAfter(response.headers.get('retry-after'), Date.now()),
      });
    return response;
  };
  return {
    fetch: seamFetch,
    reportRateLimit: (response, report) => reportRateLimit({ ledger, contexts }, response, report),
  };
}

export function withFixtureFetch(plugin: ConformancePlugin, fetch: NonNullable<Fixtures['fetch']>): ConformancePlugin {
  return {
    ...plugin,
    plugin: {
      ...plugin.plugin,
      create: async (settings, ctx) => {
        const session: unknown = await plugin.plugin.create(settings, ctx);
        if (!isRecord(session)) return session;
        const seam = fixtureSeam(fetch, Object.values(ctx.credentials));
        const wrapped: Record<string, unknown> = { ...session };
        for (const name of SESSION_CALLS) {
          const fn: unknown = session[name];
          if (typeof fn !== 'function') continue;
          wrapped[name] = (...args: unknown[]): unknown => {
            const last = args.length - 1;
            if (last >= 0 && isRecord(args[last])) args[last] = { ...args[last], ...seam };
            return Reflect.apply(fn, session, args);
          };
        }
        const close: unknown = session.close;
        if (typeof close === 'function') wrapped.close = (): unknown => Reflect.apply(close, session, []);
        return wrapped;
      },
    },
  };
}

// Every file below `dir` except the site's state directory: path → bytes (base64).
export async function tree(dir: string, skip: string, prefix: string[] = []): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(path.join(dir, ...prefix), { withFileTypes: true })) {
    const name = [...prefix, entry.name];
    if (name.join('/') === skip) continue;
    if (entry.isDirectory()) Object.assign(out, await tree(dir, skip, name));
    else if (entry.isFile()) out[name.join('/')] = (await readFile(path.join(dir, ...name))).toString('base64');
  }
  return out;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A session as the engine sees it: every result is unknown until validated. */
export interface UntrustedSession {
  checkConnection(op: OperationContext): Promise<unknown>;
  beginScan(scope: { kind: 'all' }, op: OperationContext): Promise<unknown>;
  listItems(scanId: string, cursor: string | null, op: OperationContext): Promise<unknown>;
  readPage(
    request: { scanId: string; nativeId: string; pageId: string; expectedRevision: string | null },
    op: OperationContext,
  ): Promise<unknown>;
  readMedia(request: { scanId: string; nativeId: string; handle: string }, op: OperationContext): Promise<unknown>;
  close(): Promise<unknown>;
}

export function asSession(value: unknown): UntrustedSession {
  assert.ok(isRecord(value), 'create() must return a session object');
  const call =
    (name: string) =>
    async (...args: unknown[]): Promise<unknown> => {
      const fn: unknown = value[name];
      if (typeof fn !== 'function') assert.fail(`session.${name} must be a function`);
      return Reflect.apply(fn, value, args);
    };
  return {
    checkConnection: call('checkConnection'),
    beginScan: call('beginScan'),
    listItems: call('listItems'),
    readPage: call('readPage'),
    readMedia: call('readMedia'),
    close: call('close'),
  };
}

/** What every check group needs: the plugin, its fixtures, its registry and a fresh site per test. */
export function conformanceKit(plugin: ConformancePlugin, fixtures: Fixtures) {
  const registry = soloRegistry(plugin);
  const hasMedia = plugin.descriptor.capabilities.media;
  // A fresh site directory with the fixture source resolved like a configuration.
  async function prepare(wrap?: (session: unknown) => unknown) {
    const dir = await mkdtemp(path.join(os.tmpdir(), `foliwake-conformance-${plugin.id}-`));
    const fixture = await fixtures.setup(dir);
    const resolved = resolveSources([{ ...fixture.source, plugin: plugin.id }], { configDir: dir });
    assert.ok(resolved.ok, resolved.ok ? '' : JSON.stringify(resolved.problems));
    const [source] = resolved.sources;
    const stateDir = path.join(dir, 'state');
    const site: SourceSite = {
      id: 'conformance',
      stateDir,
      dbPath: path.join(stateDir, 'publisher.sqlite'),
      sources: resolved.sources,
      lockWaitMs: 2000,
    };
    const runRegistry = wrap
      ? soloRegistry({
          ...plugin,
          plugin: {
            ...plugin.plugin,
            create: async (settings, ctx) => wrap(await plugin.plugin.create(settings, ctx)),
          },
        })
      : registry;
    const logs: string[] = [];
    // Git connectors: the real engine acquisition against the fixture's emulator, with a ledger of this run only.
    const ledger = new HostLedger({ dir: null });
    const repository = fixtures.repository
      ? { testSeams: { acquisition: fixtures.repository }, hostLedger: ledger }
      : {};
    const blocks = fixtures.blocks
      ? {
          siteBlocks: async () => ({
            pack: parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: fixtures.blocks })).pack,
          }),
        }
      : {};
    const sync = (options: Partial<SyncOptions> = {}): Promise<SyncResult> =>
      syncSource(site, source.id, {
        registry: runRegistry,
        env: fixture.env ?? {},
        publishedPages: async () => ({ heads: { live: null, preview: null }, pages: [] }),
        log: (_level, message) => logs.push(message),
        ...repository,
        ...blocks,
        ...options,
      });
    return { dir, fixture, site, source, sync, logs, cleanup: () => rm(dir, { recursive: true, force: true }) };
  }
  return { plugin, fixtures, registry, hasMedia, prepare };
}

export type ConformanceKit = ReturnType<typeof conformanceKit>;

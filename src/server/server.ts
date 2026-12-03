// Local development server: reads the working directory on
// every request: no cache, no build step. Loopback only. With `liveReload`
// (`foliwake dev --watch`) it also watches the local code and content and
// reloads open pages (src/server/dev-reload.ts).
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import path from 'node:path';

import {
  buildSite,
  formatDiagnostic,
  normalizePathSuggestion,
} from '../content/index.js';
import type { SiteResult } from '../content/index.js';
import type { PageMapper } from '../content/page-mapping.js';
import { SHELL_LANG } from '@foliwake/release-formats/constants';
import { type SiteCode, readSiteCode } from '../content/site-code.js';
import { localReferences } from '../content/reference-resolve.js';
import { writeBlockTypes } from '../blocks/types.js';
import { createLocalMediaProvider } from '../media/index.js';
import { propertyOf } from '../publish/records.js';
import { BRAND, envName, setting, stateDir } from '@foliwake/release-formats/brand';
import { DESCRIPTOR_PATH } from '@foliwake/release-formats/descriptor';
import { isLoopbackHost, MISDIRECTED_TEXT } from '@foliwake/release-formats/hosts';
import { renderDiagnosticsPage, renderNotFoundPage } from './html.js';
import { localPageHtml } from './dev-page.js';
import { createLiveCodeWatcher } from './code-watcher.js';
import { BASE_HEADERS, CODE_PREFIXES, NotFound, decodeSegments, isEngineFile, serveCodeFile } from './local-code.js';
import { createDevChecker } from './dev-checks.js';
import { devBlocksPage } from './dev-blocks.js';
import { DEV_CLIENT_PATH, DEV_CLIENT_SCRIPT, DEV_EVENTS_PATH, type ReloadHub, createReloadHub, injectDevClient } from './dev-reload.js';
import { devPlainPath, plainPageOf } from './dev-plain.js';
import { DESCRIPTOR_URL, isTemplateAsset, sendGeneratedDescriptor } from './site-code-routes.js';
import { devSiteIssues } from './dev-site-issues.js';

const TAG = `[${BRAND.command}]`;

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 3000;

/**
 * The address the dev server listens on: 127.0.0.1, or FOLIWAKE_DEV_LISTEN_HOST (an IP address). `foliwake dev`
 * of @foliwake/cli without the engine on the computer runs this server in a container of the image and sets it to
 * 0.0.0.0 there, publishing the port on the host's 127.0.0.1 only. Pages still answer loopback names only.
 */
export function devListenHost(env: NodeJS.ProcessEnv = process.env): string {
  const host = setting('DEV_LISTEN_HOST', env);
  if (!host) return DEFAULT_HOST;
  if (net.isIP(host)) return host;
  throw new Error(`${envName('DEV_LISTEN_HOST')} must be an IP address such as 0.0.0.0; got ${JSON.stringify(host)}.`);
}

/** createDevServer() options; `cwd` is the working directory served. */
export interface DevServerOptions {
  cwd: string;
  /** Absolute content root (default `<cwd>/content`). */
  contentRoot?: string;
  /** The path mappings of the content root's sources (buildSite `mapper`); absent: none. */
  mapper?: PageMapper | null;
  /** The source IDs of a combined multi-source root (buildSite `sourceRoots`); absent: one root. */
  sourceRoots?: readonly string[] | null;
  lang?: string;
  log?: (text: string) => void;
  /** Dev auto-reload: serves its event stream and client and injects the client into every HTML response. */
  reload?: ReloadHub;
}

/** Options of `foliwake dev --watch` (browser auto-reload). */
export interface LiveReloadOptions {
  /** quiet window merging several saves into one reload (default 200 ms) */
  debounceMs?: number;
  /**
   * Code watching backend: true = stat polling, false = native fs.watch events
   * (`--watch-polling` / `--no-watch-polling`). Absent: FOLIWAKE_WATCH_POLLING,
   * then the platform default (polling on macOS). See resolveWatchPolling.
   */
  polling?: boolean;
  /** polling interval for local code roots (including editor/) (default 1000 ms; polling only) */
  codePollingIntervalMs?: number;
}

/** startDevServer() options. */
export interface StartDevServerOptions extends DevServerOptions {
  port?: number;
  /** Re-validate after file changes (file source with periodic rescans). */
  watch?: boolean;
  rescanIntervalMs?: number;
  /** `--watch`: reload open browser pages after local changes (implies `watch`). */
  liveReload?: boolean | LiveReloadOptions;
}

/** The dev server: an http.Server that can also re-validate the site. */
export type DevServer = http.Server & {
  loadSite(): Promise<SiteResult>;
  reload?: ReloadHub;
  /** startDevServer(): resolves once watchers and timers are released after close. */
  stopped?: Promise<void>;
};

// The request method as Node reports it.
type Method = string | undefined;

export function createDevServer({
  cwd,
  contentRoot = path.join(cwd, 'content'),
  mapper = null,
  sourceRoots = null,
  lang = SHELL_LANG,
  log = (text) => process.stderr.write(text + '\n'),
  reload,
}: DevServerOptions): DevServer {
  let lastReport: string | null = null;
  // One long-lived provider: decode validation is memoised, variants are cached on disk.
  const media = createLocalMediaProvider({ contentRoot, cacheDir: path.join(stateDir(cwd), 'cache', 'media') });

  // The block folders as of the last rebuild: the generated descriptor and each page's block stylesheets come from it.
  let siteCode: SiteCode | null = null;

  // Types of the blocks for editors (.foliwake/types/, blocks/types.ts), rewritten with every rebuild. A failure
  // (a linked folder, a read-only checkout) is shown and the server goes on: pages do not need them.
  let typesProblem: string | null = null;
  async function writeTypes(code: SiteCode): Promise<void> {
    const problem = await writeBlockTypes(cwd, code.pack).then(() => null, (error: Error) => error.message);
    if (problem !== null && problem !== typesProblem) log(`${TAG} block types for editors not written: ${problem}`);
    typesProblem = problem;
  }

  async function loadSite(): Promise<SiteResult> {
    siteCode = await readSiteCode(cwd);
    const { problem, otherIssues } = devSiteIssues(siteCode);
    await writeTypes(siteCode);
    const site = await buildSite({
      cwd,
      contentRoot,
      media,
      siteBlocks: { pack: siteCode.pack, ...(problem ? { problem } : {}) },
      templates: siteCode.templates,
      authoringDefault: siteCode.authoringDefault,
      externalLinks: siteCode.externalLinks,
      mapper,
      sourceRoots,
      references: localReferences(siteCode.references),
    });
    // Print the terminal form whenever the set of diagnostics changes.
    const otherLines = otherIssues.map((issue) => `${issue.file}: ${issue.message}`);
    const report = [...site.diagnostics.map(formatDiagnostic), ...otherLines].join('\n');
    if (report !== lastReport) {
      lastReport = report;
      log(report ? `${TAG} diagnostics:\n${report}` : `${TAG} content OK, no diagnostics`);
    }
    return site;
  }

  function send(res: ServerResponse, status: number, headers: OutgoingHttpHeaders, body: string | Buffer, method: Method): void {
    res.writeHead(status, { ...BASE_HEADERS, ...headers });
    res.end(method === 'HEAD' ? undefined : body);
  }

  // Every HTML response of the dev server goes through here, so with --watch
  // pages, diagnostics pages and 404 pages all reload after the next change.
  function sendHtml(res: ServerResponse, status: number, html: string, method: Method): void {
    send(res, status, { 'Content-Type': 'text/html; charset=utf-8' }, reload ? injectDevClient(html, reload.generation()) : html, method);
  }

  const serveCode = (res: ServerResponse, prefix: string, rest: string[], method: Method): Promise<void> => serveCodeFile(res, cwd, prefix, rest, method);

  // Only generated variants are served (/media/<path>?w=<width>); original
  // files never leave the working directory.
  async function serveMedia(res: ServerResponse, rest: string[], query: URLSearchParams, method: Method): Promise<void> {
    if (rest.length === 0 || rest.some((s) => s === '')) throw new NotFound();
    const width = Number(query.get('w'));
    if (!query.has('w') || !Number.isInteger(width) || width <= 0) throw new NotFound();
    const result = await media.variant({ relativePath: rest.join('/'), width });
    if (!result.ok) throw new NotFound();
    send(res, 200, { 'Content-Type': result.contentType, 'Content-Length': result.bytes.length }, result.bytes, method);
  }

  async function serveDiagnostics(res: ServerResponse, method: Method): Promise<void> {
    const site = await loadSite();
    const errors = site.diagnostics.filter((d) => d.severity === 'error').length;
    sendHtml(
      res,
      200,
      renderDiagnosticsPage({
        title: 'Content diagnostics',
        intro: `${site.pages.length} page(s), ${site.diagnostics.length} diagnostic(s), ${errors} error(s).`,
        diagnostics: site.diagnostics,
      }),
      method,
    );
  }

  // components/components.json as parsed JSON; null when it is missing or not JSON
  // (`check` and the loader report that, the shell just links no component CSS).
  async function readDescriptorFile(): Promise<unknown> {
    try {
      return JSON.parse(await readFile(path.join(cwd, DESCRIPTOR_PATH), 'utf8'));
    } catch {
      return null;
    }
  }

  async function servePage(res: ServerResponse, rawPath: string, method: Method): Promise<void> {
    const site = await loadSite();
    const matches = site.pages.filter((page) => page.path === rawPath);
    if (matches.length === 0) {
      // A non-normalized form of an existing path is redirected (§9).
      const suggestion = normalizePathSuggestion(rawPath);
      if (suggestion !== rawPath && site.pages.some((page) => page.path === suggestion)) {
        return send(res, 308, { Location: suggestion }, '', method);
      }
      throw new NotFound();
    }
    const failing = matches.filter(
      (page) => page.body == null || page.diagnostics.some((d) => d.severity === 'error'),
    );
    if (failing.length > 0) {
      const diagnostics = failing.flatMap((page) => page.diagnostics);
      return sendHtml(
        res,
        500,
        renderDiagnosticsPage({
          title: `Cannot render ${rawPath}`,
          intro: `The page source has ${diagnostics.filter((d) => d.severity === 'error').length} error(s).`,
          diagnostics,
        }),
        method,
      );
    }
    // The stylesheets of the components on this page are linked by the shell, so they
    // apply at first paint (no flash of unstyled blocks); the loader reuses these links.
    // The descriptor: the one read with the site code (generated from block folders or the
    // hand-written file), else the file in the working directory, read each time.
    const descriptor = siteCode?.descriptor ?? (await readDescriptorFile());
    sendHtml(res, 200, localPageHtml(matches[0], lang, siteCode, descriptor), method);
  }

  // `<page path>.plain.html`: the page's body without the shell, as preview and live serve it.
  async function servePlain(res: ServerResponse, plainPath: string, method: Method): Promise<void> {
    const site = await loadSite();
    const paths = new Set(site.pages.flatMap((page) => (page.path === null ? [] : [page.path])));
    const pagePath = plainPageOf(paths, plainPath);
    if (pagePath === null) {
      const text = 'Both / and /index are pages; /index.plain.html names neither.\n';
      return send(res, 409, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, text, method);
    }
    const page = site.pages.find((candidate) => candidate.path === pagePath && candidate.body != null);
    if (!page) return servePage(res, pagePath, method); // its diagnostics page, or 404
    // The fragment as the origin serves it: no shell and no live-reload script.
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
    send(res, 200, headers, String(page.body), method);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method;
    // Working files are served to loopback names only (DNS rebinding).
    if (!isLoopbackHost(req.headers.host)) {
      return send(res, 421, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, MISDIRECTED_TEXT, method);
    }
    if (reload && (req.url ?? '').split('?', 1)[0] === DEV_EVENTS_PATH) {
      if (method !== 'GET') return send(res, 405, { Allow: 'GET', 'Content-Type': 'text/plain; charset=utf-8' }, 'Method not allowed\n', method);
      return reload.handleEvents(req, res);
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return send(res, 405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' }, 'Method not allowed\n', method);
    }
    const rawPath = (req.url ?? '/').split(/[?#]/, 1)[0] || '/';
    const query = new URLSearchParams((req.url ?? '').split('#', 1)[0].split('?')[1] ?? '');
    try {
      if (!rawPath.startsWith('/')) throw new NotFound();
      const segments = decodeSegments(rawPath);
      const [first, ...rest] = segments;
      // A site without a hand-written descriptor gets the one generated from its block folders,
      // read now: a page of /_dev/blocks may be the first one opened, before any site page.
      if (rawPath === DESCRIPTOR_URL) siteCode = await readSiteCode(cwd);
      if (rawPath === DESCRIPTOR_URL && siteCode && sendGeneratedDescriptor(res, siteCode, method)) return;
      if ((CODE_PREFIXES.includes(first) && segments.length > 1) || isEngineFile(segments)) return await serveCode(res, first, rest, method);
      if (isTemplateAsset(segments, siteCode?.templates)) return await serveCode(res, first, rest, method);
      if (first === 'media' && segments.length > 1) return await serveMedia(res, rest, query, method);
      if (rawPath === '/_dev/diagnostics') return await serveDiagnostics(res, method);
      const blocksPage = await devBlocksPage(cwd, rawPath, lang);
      if (blocksPage) return sendHtml(res, blocksPage.status, blocksPage.html, method);
      if (reload && rawPath === DEV_CLIENT_PATH) return send(res, 200, { 'Content-Type': 'text/javascript; charset=utf-8' }, DEV_CLIENT_SCRIPT, method);
      if (segments.some((s) => s.startsWith('.'))) throw new NotFound();
      const plainPath = devPlainPath(rawPath);
      if (plainPath !== null) return await servePlain(res, plainPath, method);
      return await servePage(res, rawPath, method);
    } catch (error) {
      if (error instanceof NotFound || propertyOf(error, 'code') === 'ENOENT' || propertyOf(error, 'code') === 'EISDIR') {
        return sendHtml(res, 404, renderNotFoundPage(rawPath), method);
      }
      log(`${TAG} internal error for ${rawPath}: ${propertyOf(error, 'stack') ?? error}`);
      if (res.headersSent) {
        res.destroy(error instanceof Error ? error : undefined);
        return;
      }
      return send(res, 500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Internal server error; see the terminal.\n', method);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res);
  });
  return Object.assign(server, { loadSite });
}

// Starts listening on loopback. Rejects (instead of choosing another port)
// when the port is busy.
// With `watch`, a file source (watcher + periodic rescans) re-validates the
// site after every settled change, so diagnostics reach the terminal without
// a browser request. Pages are still rendered fresh on every request.
// With `liveReload` (`--watch`), local code roots (including editor/)
// is watched too and open pages get one debounced reload per burst of
// changes, plus an overlay of the current problems. Only local files are
// watched. server.close() first stops the watchers and ends every event
// stream, so it completes promptly.
export async function startDevServer({ port = DEFAULT_PORT, watch = false, rescanIntervalMs, liveReload = false, ...options }: StartDevServerOptions): Promise<DevServer> {
  const host = devListenHost(); // refused before anything starts
  const log = options.log ?? ((text: string) => process.stderr.write(text + '\n'));
  const live = liveReload === false ? null : liveReload === true ? {} : liveReload;
  let server: DevServer | null = null;
  let reload: ReloadHub | undefined;
  if (live) {
    const checker = createDevChecker({ cwd: options.cwd });
    reload = createReloadHub({
      ...(live.debounceMs === undefined ? {} : { debounceMs: live.debounceMs }),
      log: (text) => log(`${TAG} ${text}`),
      check: () => checker.check(async () => (server ? (await server.loadSite()).diagnostics : [])),
    });
  }
  const created = createDevServer({ ...options, ...(reload ? { reload } : {}) });
  server = Object.assign(created, reload ? { reload } : {});
  const stops: Array<() => Promise<void> | void> = [];
  // close() ends the event streams right away (they would hold the server
  // open). Watchers and timers stop once the server has closed, after the
  // caller's close callback: closing an fs.watch watcher is synchronous and
  // can take seconds on some macOS hosts, which must not delay Ctrl+C.
  let stopping: Promise<void> | null = null;
  const stopAll = (): Promise<void> => {
    stopping ??= Promise.allSettled(stops.map((stop) => stop())).then(() => undefined);
    return stopping;
  };
  let resolveStopped: () => void = () => {};
  const stopped = new Promise<void>((resolve) => (resolveStopped = resolve));
  created.once('close', () => setImmediate(() => void stopAll().then(resolveStopped)));
  const originalClose = created.close.bind(created);
  created.close = ((callback?: (error?: Error) => void) => {
    reload?.stop();
    return originalClose(callback);
  }) as typeof created.close;
  Object.assign(created, { stopped });

  await new Promise<void>((resolve, reject) => {
    created.once('error', reject);
    created.listen(port, host, () => {
      created.off('error', reject);
      resolve();
    });
  });
  try {
    let contentStarted = false;
    if (watch || live) {
      const { createContentSource } = await import('../source/index.js');
      const source = createContentSource({
        cwd: options.cwd,
        contentRoot: options.contentRoot,
        ...(rescanIntervalMs === undefined ? {} : { rescanIntervalMs }),
        onChange: (change) => {
          if (reload && !contentStarted) return; // the initial scan is the baseline, not a change
          if (reload) reload.notify(change.events.map((event) => projectFile(event.file)));
          else created.loadSite().catch((error: unknown) => log(`${TAG} validation failed: ${propertyOf(error, 'message')}`));
        },
        onError: (error) => log(`${TAG} file watching: ${propertyOf(error, 'message')}; periodic rescans continue`),
      });
      stops.push(() => source.stop());
      await source.start();
      contentStarted = true;
    }
    if (live && reload) {
      const hub = reload;
      const code = createLiveCodeWatcher({
        cwd: options.cwd,
        ...(live.polling === undefined ? {} : { polling: live.polling }),
        log: (line) => log(`${TAG} ${line}`),
        ...(live.codePollingIntervalMs === undefined ? {} : { pollingIntervalMs: live.codePollingIntervalMs }),
        onChange: (files) => hub.notify(files),
        onError: (error) => log(`${TAG} code watching: ${propertyOf(error, 'message')}`),
      });
      stops.push(() => code.stop());
      await code.start();
      const initial = await hub.refresh();
      if (initial.length) log(`${TAG} ${initial.length} problem(s) in the working files; open pages show them until they are fixed.`);
    }
  } catch (error) {
    reload?.stop();
    await new Promise<void>((resolve) => originalClose(() => resolve()));
    await stopped;
    throw error;
  }
  return server;
}

// A file named by a content-source event (cwd-relative); never an absolute path.
function projectFile(file: string): string {
  return path.isAbsolute(file) ? path.basename(file) : file.split(path.sep).join('/');
}

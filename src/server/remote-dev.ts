// `foliwake dev --remote [preview|live]`: local frontend code against content
// from a deployed Foliwake site (contract §9 dev server).
//
// The remote document is never passed through. It is parsed (parse5, a
// WHATWG HTML parser) and only content is kept: the children of <main>,
// <title>, <meta name="description">, <html lang>, <html data-html-contract>
// and <html data-template>. That body is wrapped in the LOCAL shell
// (renderPageShell), which links the local /styles and /scripts, the local
// template the page names (stylesheet and script, as preview and live place
// them), and the local stylesheets of the components the page uses (as the
// local descriptor declares them: components/components.json, or the one the
// engine generates from the block folders, as a code release does). The remote shell's
// /code/cd_… links are never copied and /code/… is refused, so deployed
// JavaScript and CSS cannot load.
//
// Routes (classifyRemoteRoute):
//   /components/components.json           the descriptor generated from the block folders when the site
//                                         has no hand-written one (remote-dev-code.ts serveSiteCode)
//   /templates/<name>/…/<code file>       local: a declared template's asset, else a local 404
//   local code roots, including /editor/…   local working files (as in local mode)
//   /media/<64 hex>.<image ext>           fetched from the remote origin
//   /media/<64 hex>.<any other kind>      the same, passed on as it comes, with ranges (remote-dev-files.ts)
//   /code/…                               refused (404 with an explanation)
//   /_dev/…, /_foliwake/blocks             local dev endpoints (block catalog: dev-blocks.ts)
//   anything else                         the remote page, in the local shell
//
// It is not a proxy: requests go only to the one configured origin, with GET,
// a fixed set of request headers (remoteRequestHeaders) and redirect:'manual';
// nothing from the browser request is forwarded except the path, the query,
// a validated Accept-Language and, for a file, a validated range and ETag. Only a fixed set of response headers is
// produced (pickRemoteHeaders). The credential stays in this process.
//
// Remote mode reads the local site code (block folders, templates, site.yaml),
// but never opens the content folder, the site configuration, the state
// database, the store or plugins, and never polls the remote site: a page is
// fetched when the browser asks for it.
import http, { type IncomingMessage, type ServerResponse } from 'node:http';

import { COMPONENT_SCHEMAS, HTML_CONTRACT } from '../content/index.js';
import { checkDescriptor } from '../content/descriptor-check.js';
import { DESCRIPTOR_PATH } from '@foliwake/release-formats/descriptor';
import { createLiveCodeWatcher } from './code-watcher.js';
import { createDevChecker, toProblem } from './dev-checks.js';
import { devBlocksPage } from './dev-blocks.js';
import { DEV_EVENTS_PATH, type ReloadHub, createReloadHub, formatProblem, serveDevScript } from './dev-reload.js';
import { NotFound, serveCodeFile } from './local-code.js';
import type { RemoteTarget } from './remote-config.js';
import type { LiveReloadOptions } from './server.js';
import { DEFAULT_REMOTE_TIMEOUT_MS, DEPLOYED_CODE_TEXT, LISTEN_HOST, TAG, authHintOf, checkLocalRequest, classifyRemoteRoute } from './remote-dev-helpers.js';
import { renderRemoteErrorPage } from './remote-dev-page.js';
import { serveSiteCode } from './remote-dev-code.js';
import {
  type FetchLike,
  type RemoteCore,
  type ResponseSteps,
  redirectStep,
  renderSteps,
  responseSteps,
  upstreamSteps,
} from './remote-dev-steps.js';
import { fileStep } from './remote-dev-files.js';
import {
  diagnosticsStep,
  mediaAnswerStep,
  mediaRefusalStep,
  mediaStep,
  pageAnswerStep,
  pageErrorStep,
  pageStep,
} from './remote-dev-serve.js';

export {
  type LocalRequestCheck,
  type RemoteRoute,
  DEFAULT_REMOTE_TIMEOUT_MS,
  DEPLOYED_CODE_TEXT,
  REMOTE_FILE_PATTERN,
  REMOTE_MEDIA_CACHE,
  REMOTE_MEDIA_PATTERN,
  checkLocalRequest,
  classifyRemoteRoute,
  pickRemoteHeaders,
  remoteRequestHeaders,
  remoteUrl,
} from './remote-dev-helpers.js';
export {
  type RemotePage,
  compatibilityProblems,
  extractRemotePage,
  remoteText,
  renderRemoteErrorPage,
} from './remote-dev-page.js';
export { type LocalDescriptor, localDescriptorOf, remoteTemplate } from './remote-dev-code.js';

// ---------- the server ----------

// A request that failed: a local 404 page for a path that is not served, else a 500 (logged).
function answerFailure(
  { sendHtml, sendText, say }: Pick<ResponseSteps, 'sendHtml' | 'sendText'> & { say: (text: string) => void },
  res: ServerResponse,
  rawPath: string,
  method: string | undefined,
  error: unknown,
): void {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (error instanceof NotFound || code === 'ENOENT' || code === 'EISDIR') {
    const message = `${rawPath} is not served by foliwake dev --remote ` +
      '(local code roots include editor/ and declared templates/; remote: pages and /media/<sha256>.<ext>).';
    return sendHtml(res, 404, renderRemoteErrorPage({ title: 'Not found', lines: [message] }), method);
  }
  say(`internal error for ${rawPath}: ${(error as Error)?.stack ?? String(error)}`);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  sendText(res, 500, 'Internal server error; see the terminal.\n', method);
}

export interface RemoteDevServerOptions {
  cwd: string;
  target: RemoteTarget;
  /** The Authorization header value (from the environment), or null. */
  authorization: string | null;
  /** Applied to every message that leaves the process (terminal and browser). */
  redact?: (text: string) => string;
  log?: (text: string) => void;
  reload?: ReloadHub;
  /** Replaces global fetch (tests). */
  fetch?: FetchLike;
  timeoutMs?: number;
}

export type RemoteDevServer = http.Server & {
  reload?: ReloadHub;
  stopped?: Promise<void>;
};

export function createRemoteDevServer({ cwd, target, authorization, redact = (t) => t, log = (text) => process.stderr.write(text + '\n'), reload, fetch: fetchImpl = (input, init) => fetch(input, init), timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS }: RemoteDevServerOptions): RemoteDevServer {
  const { channel, origin } = target;
  const say = (text: string): void => log(redact(`${TAG} ${text}`));

  const authHint = authHintOf(target);

  const core: RemoteCore = { cwd, target, channel, origin, say, redact, reload, authHint };
  const { send, sendText, sendHtml, sendError, generations } = responseSteps(core);
  const upstream = upstreamSteps({ timeoutMs, fetchImpl, authorization });
  const { withUpstreamSignal, withUpstreamWatch, abortActive, dropCancelled, fetchRemote } = upstream;
  const { redirect } = redirectStep(core, { send, sendText, sendError });
  const { descriptorState, renderRemote } = renderSteps(core);
  const { answerPageError } = pageErrorStep(core, { sendError, sendHtml, renderRemote });
  const { answerPage } = pageAnswerStep(core, { sendError, sendHtml, renderRemote, answerPageError });
  const { servePage } = pageStep(core, { fetchRemote, dropCancelled, sendError, redirect, answerPage });
  const { answerMedia } = mediaAnswerStep(core, { dropCancelled, send, sendText });
  const { refuseMedia } = mediaRefusalStep(core, { sendText });
  const { serveMedia } = mediaStep(core, { fetchRemote, dropCancelled, sendText, redirect, refuseMedia, answerMedia });
  const { serveFile } = fileStep(core, { fetchRemote, dropCancelled, send, sendText, redirect, refuseMedia });
  const { serveDiagnostics } = diagnosticsStep(core, { descriptorState, sendHtml });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method;
    if (reload) generations.set(res, reload.generation());
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    const allowed = checkLocalRequest({ host: req.headers.host, origin: req.headers.origin }, port);
    if (!allowed.ok) return sendText(res, allowed.status, allowed.message, method);
    const rawUrl = req.url ?? '/';
    const rawPath = rawUrl.split(/[?#]/, 1)[0] || '/';
    const queryIndex = rawUrl.indexOf('?');
    const query = queryIndex >= 0 ? rawUrl.slice(queryIndex + 1).split('#', 1)[0] : '';
    if (reload && rawPath === DEV_EVENTS_PATH) {
      if (method !== 'GET') return sendText(res, 405, 'Method not allowed\n', method, { Allow: 'GET' });
      return reload.handleEvents(req, res);
    }
    if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method not allowed\n', method, { Allow: 'GET, HEAD' });
    const route = classifyRemoteRoute(rawPath);
    let page;
    try {
      const siteCodeRoute = route.kind === 'code' || route.kind === 'page';
      if (siteCodeRoute && (await serveSiteCode(res, cwd, rawPath, method))) return;
      switch (route.kind) {
        case 'code':
          return await serveCodeFile(res, cwd, route.prefix, route.rest, method);
        case 'media':
          return await withUpstreamSignal(res, (signal, cancelled) => serveMedia(req, res, route.path, method, signal, cancelled));
        case 'file':
          return await withUpstreamWatch(res, (watch, cancelled) => serveFile(req, res, route.path, watch, cancelled));
        case 'deployed-code':
          return sendText(res, 404, DEPLOYED_CODE_TEXT, method);
        case 'dev':
          if (rawPath === '/_dev/diagnostics') return await serveDiagnostics(res, method);
          if ((page = await devBlocksPage(cwd, rawPath))) return sendHtml(res, page.status, page.html, method);
          if (reload && serveDevScript(res, rawPath, method)) return;
          throw new NotFound();
        case 'page':
          return await withUpstreamSignal(res, (signal, cancelled) => servePage(req, res, route.path, query, method, signal, cancelled));
        default:
          throw new NotFound();
      }
    } catch (error) {
      return answerFailure({ sendHtml, sendText, say }, res, rawPath, method, error);
    }
  }

  const server: RemoteDevServer = http.createServer((req, res) => {
    void handle(req, res);
  });
  // Stopping the server also cancels the remote requests still in progress.
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    abortActive();
    return close(callback);
  }) as typeof server.close;
  return server;
}

/** startRemoteDevServer() options. */
export interface StartRemoteDevServerOptions extends Omit<RemoteDevServerOptions, 'reload'> {
  port: number;
  /** `--watch`: reload open pages after changes of local code roots (including editor/). */
  liveReload?: boolean | LiveReloadOptions;
}

/**
 * Starts remote mode on 127.0.0.1. With `liveReload`, only local code is
 * watched (the remote site is never polled); a reload fetches the page again.
 * server.close() stops the event streams at once and the watchers after it.
 */
export async function startRemoteDevServer({ port, liveReload = false, ...options }: StartRemoteDevServerOptions): Promise<RemoteDevServer> {
  const log = options.log ?? ((text: string) => process.stderr.write(text + '\n'));
  const redact = options.redact ?? ((t: string) => t);
  const live = liveReload === false ? null : liveReload === true ? {} : liveReload;
  let reload: ReloadHub | undefined;
  if (live) {
    const checker = createDevChecker({ cwd: options.cwd });
    reload = createReloadHub({
      ...(live.debounceMs === undefined ? {} : { debounceMs: live.debounceMs }),
      log: (text) => log(redact(`${TAG} ${text}`)),
      check: () => checker.check(async () => []),
    });
  }
  const server = createRemoteDevServer({ ...options, ...(reload ? { reload } : {}) });
  if (reload) server.reload = reload;
  const stops: Array<() => Promise<void> | void> = [];
  let stopping: Promise<void> | null = null;
  const stopAll = (): Promise<void> => {
    stopping ??= Promise.allSettled(stops.map((stop) => stop())).then(() => undefined);
    return stopping;
  };
  let resolveStopped: () => void = () => {};
  server.stopped = new Promise<void>((resolve) => (resolveStopped = resolve));
  server.once('close', () => setImmediate(() => void stopAll().then(resolveStopped)));
  const originalClose = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    reload?.stop();
    return originalClose(callback);
  }) as typeof server.close;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LISTEN_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    if (live && reload) {
      const hub = reload;
      const code = createLiveCodeWatcher({
        cwd: options.cwd,
        ...(live.polling === undefined ? {} : { polling: live.polling }),
        ...(live.codePollingIntervalMs === undefined ? {} : { pollingIntervalMs: live.codePollingIntervalMs }),
        log: (line) => log(redact(`${TAG} ${line}`)),
        onChange: (files) => hub.notify(files),
        onError: (error) => log(redact(`${TAG} code watching: ${(error as Error)?.message ?? String(error)}`)),
      });
      stops.push(() => code.stop());
      await code.start();
      const initial = await hub.refresh();
      if (initial.length) log(redact(`${TAG} ${initial.length} problem(s) in the local code; open pages show them until they are fixed:\n${initial.map(formatProblem).join('\n')}`));
    } else {
      const diagnostics = await checkDescriptor({ cwd: options.cwd, htmlContract: HTML_CONTRACT, schemaNames: Object.keys(COMPONENT_SCHEMAS) });
      const errors = diagnostics.filter((d) => d.severity === 'error').map(toProblem);
      if (errors.length) log(redact(`${TAG} ${DESCRIPTOR_PATH} has ${errors.length} error(s):\n${errors.map(formatProblem).join('\n')}`));
    }
  } catch (error) {
    reload?.stop();
    await new Promise<void>((resolve) => originalClose(() => resolve()));
    await server.stopped;
    throw error;
  }
  return server;
}

// The steps of one remote dev server (remote-dev.ts createRemoteDevServer): responses, upstream
// requests, remote redirects and the rendering of a remote page in the local shell. Each factory
// returns the functions under the names the server uses.

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

import { COMPONENT_SCHEMAS, HTML_CONTRACT } from '../content/index.js';
import type { Diagnostic } from '../content/diagnostics.js';
import { checkDescriptor } from '../content/descriptor-check.js';
import { type SiteCode, readSiteCode } from '../content/site-code.js';
import { shellStylesheets } from '@foliwake/release-formats/descriptor';
import { IdleWatch } from '../shared/idle-watch.js';
import { type DevProblem, type ReloadHub, formatProblem, injectDevClient } from './dev-reload.js';
import { renderPageShell } from './html.js';
import { BASE_HEADERS } from './local-code.js';
import type { RemoteTarget } from './remote-config.js';
import { type RemoteKind, classifyRemoteRoute, remoteRequestHeaders } from './remote-dev-helpers.js';
import { type LocalDescriptor, localDescriptorOf, remoteTemplate } from './remote-dev-code.js';
import {
  type RemotePage,
  compatibilityProblems,
  noticeBanner,
  problemsBanner,
  renderRemoteErrorPage,
} from './remote-dev-page.js';

export type Method = string | undefined;
export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

/** What every step of one remote dev server shares. */
export interface RemoteCore {
  cwd: string;
  target: RemoteTarget;
  channel: RemoteTarget['channel'];
  origin: RemoteTarget['origin'];
  say: (text: string) => void;
  redact: (text: string) => string;
  reload: ReloadHub | undefined;
  authHint: string;
}

export function responseSteps(core: RemoteCore) {
  const { channel, say, redact, reload } = core;

  function send(
    res: ServerResponse,
    status: number,
    headers: OutgoingHttpHeaders,
    body: string | Buffer,
    method: Method,
  ): void {
    res.writeHead(status, { ...BASE_HEADERS, ...headers });
    res.end(method === 'HEAD' ? undefined : typeof body === 'string' ? redact(body) : body);
  }

  function sendText(
    res: ServerResponse,
    status: number,
    text: string,
    method: Method,
    headers: OutgoingHttpHeaders = {},
  ): void {
    send(res, status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers }, text, method);
  }

  // The change generation when each request arrived: a local change while the
  // remote page is being fetched makes the client reload once it connects.
  const generations = new WeakMap<ServerResponse, number>();

  // Every HTML response goes through here: with --watch it gets the dev client.
  function sendHtml(
    res: ServerResponse,
    status: number,
    html: string,
    method: Method,
    headers: OutgoingHttpHeaders = {},
  ): void {
    const page = reload ? injectDevClient(html, reload, generations.get(res)) : html;
    send(
      res,
      status,
      { 'Content-Type': 'text/html; charset=utf-8', 'X-Foliwake-Remote': channel, ...headers },
      page,
      method,
    );
  }

  function sendError(
    res: ServerResponse,
    status: number,
    method: Method,
    title: string,
    lines: string[],
    detail: string | null = null,
    headers: OutgoingHttpHeaders = {},
  ): void {
    say(`${channel} ${title}: ${lines.join(' ')}`);
    sendHtml(res, status, renderRemoteErrorPage({ title, lines, detail }), method, headers);
  }
  return { send, sendText, sendHtml, sendError, generations };
}

export type ResponseSteps = ReturnType<typeof responseSteps>;

export function upstreamSteps({
  timeoutMs,
  fetchImpl,
  authorization,
}: {
  timeoutMs: number;
  fetchImpl: FetchLike;
  authorization: string | null;
}) {
  // Upstream requests in progress: server.close() aborts them all.
  const active = new Set<AbortController>();

  /**
   * Runs one remote request with a signal that aborts when the browser goes
   * away before the response is complete (the ServerResponse closes without
   * having finished; a completed request's normal close is not cancellation)
   * or when the server stops. The signal stays active while the remote body
   * is read; the listener is removed when `work` settles.
   */
  async function withGoneSignal(res: ServerResponse, work: (gone: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    const onClose = (): void => {
      if (!res.writableFinished) controller.abort(new Error('the browser closed the request'));
    };
    if (res.destroyed) onClose();
    else res.once('close', onClose);
    active.add(controller);
    try {
      await work(controller.signal);
    } finally {
      res.off('close', onClose);
      active.delete(controller);
    }
  }

  /** The same for an answer that is read whole: the signal also aborts after timeoutMs. */
  const withUpstreamSignal = (
    res: ServerResponse,
    work: (signal: AbortSignal, cancelled: () => boolean) => Promise<void>,
  ): Promise<void> =>
    withGoneSignal(res, (gone) => work(AbortSignal.any([gone, AbortSignal.timeout(timeoutMs)]), () => gone.aborted));

  /** The same for a file that is passed on as it comes: it may take any time, but no wait of it over timeoutMs. */
  const withUpstreamWatch = (
    res: ServerResponse,
    work: (watch: IdleWatch, cancelled: () => boolean) => Promise<void>,
  ): Promise<void> => withGoneSignal(res, (gone) => work(new IdleWatch(gone, timeoutMs), () => gone.aborted));

  /** Aborts every upstream request in progress (server stop). */
  function abortActive(): void {
    for (const controller of active) controller.abort(new Error('the dev server is stopping'));
    active.clear();
  }

  // A request cancelled by the browser or by a server stop gets no answer.
  function dropCancelled(res: ServerResponse): void {
    if (!res.destroyed) res.destroy();
  }

  async function fetchRemote(
    url: URL,
    kind: RemoteKind,
    req: IncomingMessage,
    signal: AbortSignal,
    more: { method?: 'GET' | 'HEAD'; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const fixed = remoteRequestHeaders({ kind, acceptLanguage: req.headers['accept-language'], authorization });
    const { method = 'GET', headers = {} } = more;
    return fetchImpl(url, { method, redirect: 'manual', headers: { ...fixed, ...headers }, signal });
  }
  return { withUpstreamSignal, withUpstreamWatch, abortActive, dropCancelled, fetchRemote };
}

export type UpstreamSteps = ReturnType<typeof upstreamSteps>;

export function redirectStep(
  core: RemoteCore,
  { send, sendText, sendError }: Pick<ResponseSteps, 'send' | 'sendText' | 'sendError'>,
) {
  const { channel, origin, target } = core;

  /**
   * The local Location for a remote redirect target on the configured origin,
   * or null. It must classify as a page or a media path by the same route rules
   * as a browser request (no `//host`, no backslashes, no empty or dot
   * segments, no /code, /_dev or local code paths), and it is checked to
   * resolve to the same origin as this listener, so it can never become a
   * network-path (`//host/…`) redirect.
   */
  function localRedirectTarget(next: URL): string | null {
    const route = classifyRemoteRoute(next.pathname);
    if (route.kind !== 'page' && route.kind !== 'media' && route.kind !== 'file') return null;
    if (!next.pathname.startsWith('/') || next.pathname.startsWith('//') || /\\/.test(next.pathname)) return null;
    const local = `${next.pathname}${next.search}${next.hash}`;
    const base = 'http://127.0.0.1';
    let resolved: URL;
    try {
      resolved = new URL(local, base);
    } catch {
      return null;
    }
    const canonical = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    return resolved.origin === base && canonical === local ? local : null;
  }

  // Answers a remote redirect: same origin → the same path locally; anything else → refused.
  function redirect(res: ServerResponse, response: Response, url: URL, method: Method, kind: 'page' | 'media'): void {
    const location = response.headers.get('location');
    let next: URL | null = null;
    try {
      next = location ? new URL(location, url) : null;
    } catch {
      next = null;
    }
    void response.body?.cancel().catch(() => {});
    if (next && next.origin === origin && !next.username && !next.password) {
      const local = localRedirectTarget(next);
      if (local)
        return send(
          res,
          remoteStatus(response),
          { Location: local, 'X-Foliwake-Remote': channel },
          kind === 'page' ? `Redirect to ${local}\n` : '',
          method,
        );
      if (kind === 'media')
        return sendText(
          res,
          502,
          `The ${channel} site redirected ${url.pathname} to an unsafe path on ${origin}; foliwake dev does not follow it.\n`,
          method,
        );
      return sendError(res, 502, method, 'Redirect to an unsafe path refused', [
        `${channel} at ${origin} redirected ${url.pathname} to a path that is not a page or media path (for example //host/…).`,
        'foliwake dev --remote only redirects to page and /media paths on this local origin.',
      ]);
    }
    const where = next ? next.origin : 'an invalid location';
    if (kind === 'media')
      return sendText(
        res,
        502,
        `The ${channel} site redirected ${url.pathname} to ${where}; foliwake dev only reads from ${origin}.\n`,
        method,
      );
    return sendError(res, 502, method, `Redirect to another origin refused`, [
      `${channel} at ${origin} redirected ${url.pathname} to ${where}.`,
      'foliwake dev --remote never follows redirects to another origin and never sends the credentials there.',
      `Check the configured URL in ${target.from}.`,
    ]);
  }
  return { redirect };
}

export function renderSteps(core: RemoteCore) {
  const { cwd, channel, say } = core;
  const reported = new Map<string, string>();

  // The local site code, read on every request as a code release reads it (remote-dev-code.ts).
  async function descriptorState(): Promise<{
    descriptor: LocalDescriptor | null;
    diagnostics: Diagnostic[];
    templates: SiteCode['templates'];
  }> {
    const [siteCode, diagnostics] = await Promise.all([
      readSiteCode(cwd),
      checkDescriptor({ cwd, htmlContract: HTML_CONTRACT, schemaNames: Object.keys(COMPONENT_SCHEMAS) }),
    ]);
    return { descriptor: localDescriptorOf(siteCode), diagnostics, templates: siteCode.templates };
  }

  function report(pathname: string, problems: readonly DevProblem[]): void {
    const text = problems.map(formatProblem).join('\n');
    if ((reported.get(pathname) ?? '') === text) return;
    reported.set(pathname, text);
    if (text) say(`${pathname}: the local frontend cannot render this ${channel} page completely:\n${text}`);
    else say(`${pathname}: compatible again.`);
  }

  async function renderRemote(page: RemotePage, pathname: string, banner: string | null): Promise<string> {
    const { descriptor, diagnostics, templates } = await descriptorState();
    const { template, problems: templateProblems } = remoteTemplate(page.template, templates);
    const problems = [
      ...compatibilityProblems({ page, descriptor, descriptorDiagnostics: diagnostics }),
      ...templateProblems,
    ];
    report(pathname, problems);
    const bannerHtml = [
      banner ? noticeBanner(banner) : '',
      problems.length
        ? problemsBanner(
            `foliwake dev: ${problems.length} problem(s) between this ${channel} page and the local frontend; the content is shown below.`,
            problems,
          )
        : '',
    ]
      .filter(Boolean)
      .join('\n');
    const contract = Number(page.htmlContract);
    return renderPageShell({
      page: { title: page.title, description: page.description, body: page.body },
      lang: page.lang ?? 'en',
      htmlContract: Number.isInteger(contract) && contract > 0 ? contract : HTML_CONTRACT,
      devBanner: bannerHtml,
      componentCss: shellStylesheets(page.components, descriptor),
      template,
      chrome: page.chrome,
      translations: page.translations,
    });
  }
  return { descriptorState, renderRemote };
}

// Keep the status of a release redirect. Unversioned upstream redirects stay temporary on loopback.
function remoteStatus(response: Response) {
  if (!response.headers.has('x-site-generation')) return 302;
  return [301, 302, 308].includes(response.status) ? response.status : 302;
}

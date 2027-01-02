// What one remote dev server serves from the remote site (remote-dev.ts createRemoteDevServer): a
// page in the local shell, a content-addressed image, and the local diagnostics page. Its other files
// are remote-dev-files.ts.

import type { IncomingMessage, ServerResponse } from 'node:http';

import { HTML_CONTRACT } from '../content/index.js';
import { codeFileHeaders } from '@foliwake/release-formats/code-files';
import { DESCRIPTOR_PATH } from '@foliwake/release-formats/descriptor';
import { escapeHtml, renderDiagnosticsPage } from './html.js';
import { NotFound } from './local-code.js';
import { TooLarge, errorReason, readLimited } from './remote-fetch.js';
import {
  MAX_MEDIA_BYTES,
  MAX_PAGE_BYTES,
  MEDIA_TYPES,
  REDIRECT_STATUSES,
  REMOTE_MEDIA_CACHE,
  pickRemoteHeaders,
  remoteUrl,
} from './remote-dev-helpers.js';
import { type RemotePage, extractRemotePage, remoteText } from './remote-dev-page.js';
import type { Method, RemoteCore, ResponseSteps, UpstreamSteps } from './remote-dev-steps.js';
import type { redirectStep, renderSteps } from './remote-dev-steps.js';

type Redirect = ReturnType<typeof redirectStep>['redirect'];
type Render = ReturnType<typeof renderSteps>;

export function pageStep(
  core: RemoteCore,
  {
    fetchRemote,
    dropCancelled,
    sendError,
    redirect,
    answerPage,
  }: Pick<UpstreamSteps, 'fetchRemote' | 'dropCancelled'> &
    Pick<ResponseSteps, 'sendError'> & {
      redirect: Redirect;
      answerPage: ReturnType<typeof pageAnswerStep>['answerPage'];
    },
) {
  const { channel, origin, authHint } = core;

  async function servePage(
    req: IncomingMessage,
    res: ServerResponse,
    rawPath: string,
    query: string,
    method: Method,
    signal: AbortSignal,
    cancelled: () => boolean,
  ): Promise<void> {
    const url = remoteUrl(origin, rawPath, query);
    if (!url) throw new NotFound();
    let response: Response;
    try {
      response = await fetchRemote(url, 'page', req, signal);
    } catch (error) {
      if (cancelled()) return dropCancelled(res);
      return sendError(res, 502, method, `${channel} unavailable`, [
        `${channel} unavailable at ${origin}: ${errorReason(error)}.`,
        `Nothing else is tried (no fallback to ${channel === 'preview' ? 'live' : 'preview'}). Check that the site is up, then refresh.`,
      ]);
    }
    const remote = pickRemoteHeaders(response.headers);
    const status = response.status;
    if (REDIRECT_STATUSES.has(status)) return redirect(res, response, url, method, 'page');
    if (status === 401 || status === 403) {
      void response.body?.cancel().catch(() => {});
      return sendError(res, status, method, `Authentication failed`, [
        `authentication failed for ${channel} at ${origin} (HTTP ${status}): ${authHint}.`,
      ]);
    }
    let bytes: Buffer;
    try {
      bytes = await readLimited(response, MAX_PAGE_BYTES);
    } catch (error) {
      if (cancelled()) return dropCancelled(res);
      if (error instanceof TooLarge)
        return sendError(res, 502, method, 'Remote page too large', [
          `${channel} at ${origin} returned more than ${MAX_PAGE_BYTES} bytes for ${url.pathname}.`,
        ]);
      return sendError(res, 502, method, `${channel} unavailable`, [
        `${channel} unavailable at ${origin}: ${errorReason(error)} while reading ${url.pathname}.`,
      ]);
    }
    return answerPage(res, url, response, bytes, method, remote);
  }
  return { servePage };
}

export function pageAnswerStep(
  core: RemoteCore,
  {
    sendError,
    sendHtml,
    renderRemote,
    answerPageError,
  }: Pick<ResponseSteps, 'sendError' | 'sendHtml'> & {
    renderRemote: Render['renderRemote'];
    answerPageError: ReturnType<typeof pageErrorStep>['answerPageError'];
  },
) {
  const { channel, origin, target } = core;

  // The answer to a remote page response whose body was read completely.
  async function answerPage(
    res: ServerResponse,
    url: URL,
    response: Response,
    bytes: Buffer,
    method: Method,
    remote: Record<string, string>,
  ): Promise<void> {
    const status = response.status;
    const html = bytes.toString('utf8');
    const isHtml = /^text\/html\b/i.test(response.headers.get('content-type') ?? '');
    if (status === 410) return sendHtml(res, 410, '', method, remote);
    if (status !== 200) return answerPageError(res, url, status, html, isHtml, method, remote);
    if (!isHtml)
      return sendError(res, 502, method, 'Not an HTML page', [
        `${channel} at ${origin} returned ${response.headers.get('content-type') ?? 'no content type'} for ${url.pathname}, not an HTML page.`,
      ]);
    const page = extractRemotePage(html);
    if (!page) {
      return sendError(res, 502, method, 'Not a Foliwake page', [
        `The ${channel} document at ${origin}${url.pathname} has no <main> element.`,
        `Check the configured URL in ${target.from}: it must be the Foliwake origin.`,
      ]);
    }
    sendHtml(res, 200, await renderRemote(page, url.pathname, null), method, remote);
  }
  return { answerPage };
}

// What a remote 404 shows in the local shell: the remote page's own content, else its text.
function notFoundPage(html: string, isHtml: boolean): RemotePage {
  const page = isHtml ? extractRemotePage(html) : null;
  if (page) return page;
  const text = isHtml ? remoteText(html) : html.trim().slice(0, 400);
  return {
    lang: null,
    htmlContract: String(HTML_CONTRACT),
    template: null,
    title: 'Not found',
    description: null,
    body: `<h1>Not found</h1>\n<p>${escapeHtml(text)}</p>`,
    chrome: {},
    components: [],
  };
}

export function pageErrorStep(
  core: RemoteCore,
  {
    sendError,
    sendHtml,
    renderRemote,
  }: Pick<ResponseSteps, 'sendError' | 'sendHtml'> & { renderRemote: Render['renderRemote'] },
) {
  const { channel, origin, say } = core;

  // The answer to a remote page that is not a 200: the remote is down, has no such page, or refuses it.
  async function answerPageError(
    res: ServerResponse,
    url: URL,
    status: number,
    html: string,
    isHtml: boolean,
    method: Method,
    remote: Record<string, string>,
  ): Promise<void> {
    if (status >= 500) {
      return sendError(
        res,
        502,
        method,
        `${channel} unavailable`,
        [
          `${channel} unavailable at ${origin}: HTTP ${status} for ${url.pathname}.`,
          `Nothing else is tried (no fallback to ${channel === 'preview' ? 'live' : 'preview'}).`,
        ],
        isHtml ? remoteText(html) : html.slice(0, 4000),
        remote,
      );
    }
    if (status === 404) {
      const shown = notFoundPage(html, isHtml);
      say(`${channel} ${url.pathname}: 404 not found at ${origin}`);
      return sendHtml(
        res,
        404,
        await renderRemote(
          shown,
          url.pathname,
          `${channel} at ${origin} has no page at ${url.pathname}${url.search} (HTTP 404). Unpublished pages are on preview only.`,
        ),
        method,
        remote,
      );
    }
    if (status !== 200) {
      const lines =
        status === 409
          ? [
              `${channel} at ${origin} cannot serve ${url.pathname} with its current code (HTTP 409). Its own explanation follows.`,
            ]
          : [`${channel} at ${origin} answered HTTP ${status} for ${url.pathname}.`];
      return sendError(
        res,
        status >= 400 && status < 500 ? status : 502,
        method,
        status === 409 ? 'Remote page incompatible (409)' : `Remote answered ${status}`,
        lines,
        isHtml ? remoteText(html) : html.slice(0, 4000),
        remote,
      );
    }
  }
  return { answerPageError };
}

/** What the browser gets when the remote site answers a request for media with a refusal or an error. */
export function mediaRefusalStep(core: RemoteCore, { sendText }: Pick<ResponseSteps, 'sendText'>) {
  const { channel, origin, say, authHint } = core;

  function refuseMedia(res: ServerResponse, response: Response, rawPath: string, method: Method): void {
    const { status } = response;
    void response.body?.cancel().catch(() => {});
    if (status === 401 || status === 403) {
      say(`authentication failed for ${channel} at ${origin} (HTTP ${status}) for ${rawPath}: ${authHint}`);
      return sendText(res, status, `authentication failed for ${channel} at ${origin}: ${authHint}.\n`, method);
    }
    if (status === 404) return sendText(res, 404, `Not found on ${channel} at ${origin}.\n`, method);
    say(`${channel} at ${origin}: HTTP ${status} for ${rawPath}`);
    return sendText(res, 502, `${channel} at ${origin} answered HTTP ${status}.\n`, method);
  }
  return { refuseMedia };
}

export function mediaStep(
  core: RemoteCore,
  {
    fetchRemote,
    dropCancelled,
    sendText,
    redirect,
    refuseMedia,
    answerMedia,
  }: Pick<UpstreamSteps, 'fetchRemote' | 'dropCancelled'> &
    Pick<ResponseSteps, 'sendText'> & {
      redirect: Redirect;
      refuseMedia: ReturnType<typeof mediaRefusalStep>['refuseMedia'];
      answerMedia: ReturnType<typeof mediaAnswerStep>['answerMedia'];
    },
) {
  const { channel, origin, say } = core;

  async function serveMedia(
    req: IncomingMessage,
    res: ServerResponse,
    rawPath: string,
    method: Method,
    signal: AbortSignal,
    cancelled: () => boolean,
  ): Promise<void> {
    const url = remoteUrl(origin, rawPath, '');
    if (!url) throw new NotFound();
    let response: Response;
    try {
      response = await fetchRemote(url, 'media', req, signal);
    } catch (error) {
      if (cancelled()) return dropCancelled(res);
      say(`${channel} unavailable at ${origin} for ${rawPath}: ${errorReason(error)}`);
      return sendText(res, 502, `${channel} unavailable at ${origin}: ${errorReason(error)}.\n`, method);
    }
    const status = response.status;
    if (REDIRECT_STATUSES.has(status)) return redirect(res, response, url, method, 'media');
    if (status !== 200) return refuseMedia(res, response, rawPath, method);
    return answerMedia(res, response, rawPath, method, cancelled);
  }
  return { serveMedia };
}

export function mediaAnswerStep(
  core: RemoteCore,
  { dropCancelled, send, sendText }: Pick<UpstreamSteps, 'dropCancelled'> & Pick<ResponseSteps, 'send' | 'sendText'>,
) {
  const { channel, origin } = core;

  // A media response with status 200: its declared type must match the extension; the body is read with a limit.
  async function answerMedia(
    res: ServerResponse,
    response: Response,
    rawPath: string,
    method: Method,
    cancelled: () => boolean,
  ): Promise<void> {
    const extension = rawPath.slice(rawPath.lastIndexOf('.') + 1);
    const expected = MEDIA_TYPES[extension];
    const declared = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    if (declared && declared !== expected) {
      void response.body?.cancel().catch(() => {});
      return sendText(
        res,
        502,
        `${channel} at ${origin} returned ${declared} for a .${extension} media file.\n`,
        method,
      );
    }
    let bytes: Buffer;
    try {
      bytes = await readLimited(response, MAX_MEDIA_BYTES);
    } catch (error) {
      if (cancelled()) return dropCancelled(res);
      return sendText(
        res,
        502,
        error instanceof TooLarge
          ? 'Media file too large.\n'
          : `${channel} unavailable at ${origin}: ${errorReason(error)}.\n`,
        method,
      );
    }
    send(
      res,
      200,
      {
        ...codeFileHeaders(`.${extension}`),
        'Content-Type': expected,
        'Content-Length': bytes.length,
        'Cache-Control': REMOTE_MEDIA_CACHE,
        'X-Foliwake-Remote': channel,
      },
      bytes,
      method,
    );
  }
  return { answerMedia };
}

export function diagnosticsStep(
  core: RemoteCore,
  { descriptorState, sendHtml }: { descriptorState: Render['descriptorState']; sendHtml: ResponseSteps['sendHtml'] },
) {
  const { channel, origin, target } = core;

  async function serveDiagnostics(res: ServerResponse, method: Method): Promise<void> {
    const { diagnostics } = await descriptorState();
    const errors = diagnostics.filter((d) => d.severity === 'error').length;
    const auth = target.auth
      ? `user "${target.auth.username}", password from ${target.auth.passwordEnv}`
      : 'no credentials';
    sendHtml(
      res,
      200,
      renderDiagnosticsPage({
        title: `Remote ${channel}: ${origin}`,
        intro: `Content from ${channel} at ${origin} (${target.from}; ${auth}); code from this checkout. ${DESCRIPTOR_PATH}: ${diagnostics.length} diagnostic(s), ${errors} error(s).`,
        diagnostics,
      }),
      method,
    );
  }
  return { serveDiagnostics };
}

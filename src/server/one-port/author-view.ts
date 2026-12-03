// The author's view on a site's preview host:
//   GET https://<site>.<preview domain>/_foliwake/view/<document>              the page (core authors.view)
//   GET https://<site>.<preview domain>/_foliwake/view/<document>/media/<h>    one of its images (authors.viewMedia)
// Same origin as the preview, so the page loads its code (`/code/<cd>/…`) from the preview origin.
//
// It needs to know WHO asks (the view reads the source now; who looked is what quotas will count), so it
// takes an account, never the site's shared preview password:
// - `Authorization: Bearer fwk_…` (a sign-in key: the CLI's, the browser extension's);
// - the preview cookie of the hand-over (preview-gate.ts), which names the account; a browser without one
//   is sent through the hand-over (dashboard sign-in) and comes back;
// - `Basic preview:<token>` and a branch grant are refused (403): they name no one.
// The account's grant is read again on every request and core checks `preview` on the site. Branch hosts
// (`<name>.<site>.<preview domain>`, `<branch>--<site>.<domain>`) are refused: branch code runs there.
// Answers are private and never cached by a shared cache.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { escapeHtml } from '@foliwake/release-formats/html';

import { parseViewPath } from '../../core/authors/paths.js';
import { type CoreCaller, createCaller } from '../../core/caller.js';
import { CoreFailure } from '../../core/errors.js';
import type { Grant } from '../../core/grants.js';
import type { CoreRuntime } from '../../core/runtime.js';
import type { PreviewSite } from './origins.js';
import type { PreviewGate } from './preview-gate.js';

export interface AuthorViewOptions {
  runtime: CoreRuntime;
  gate: Pick<PreviewGate, 'accountOf' | 'handOver'>;
  /** The grant of a sign-in key (the API's device flow). */
  grantOfKey: (key: string) => Grant | null;
  /** The grant of an account, read now. */
  grantOfAccount: (accountId: string) => Grant | null;
  previewSite: (hostHeader: string | undefined) => PreviewSite | null;
  /** Core as this grant (tests: the view with its upstream routed to a fake); default: createCaller. */
  callerOf?: (grant: Grant) => { authors: Pick<CoreCaller['authors'], 'view' | 'viewMedia'> };
}

const PRIVATE = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' };
const STATUS_OF: Record<string, number> = { invalid: 400, unauthorized: 401, forbidden: 403, not_found: 404, conflict: 409, refused: 422, busy: 429, unavailable: 503 };

function send(req: IncomingMessage, res: ServerResponse, status: number, headers: Record<string, string>, body: Buffer | string): void {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, { ...PRIVATE, ...headers, 'Content-Length': String(bytes.byteLength) });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

/** A short page for people (the view is opened in a browser tab). */
function message(req: IncomingMessage, res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void {
  const html = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="robots" content="noindex">\n<title>Author view</title>\n</head>\n<body>\n<p>${escapeHtml(text)}</p>\n</body>\n</html>\n`;
  send(req, res, status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }, html);
}

/** Whether the request carries the site's shared preview password or a branch grant (no person). */
function sharedCredential(header: string | undefined): boolean {
  if (!header) return false;
  if (/^Bearer\s+fwk_/i.test(header)) return false;
  if (/^Bearer\s/i.test(header)) return true;
  return /^Basic\s/i.test(header) && Buffer.from(header.replace(/^Basic\s+/i, ''), 'base64').toString('utf8').startsWith('preview:');
}

/** The grant of the person asking: undefined when there is none (answered already), null when refused. */
function grantOf(options: AuthorViewOptions, req: IncomingMessage, res: ServerResponse): Grant | undefined {
  const header = req.headers.authorization;
  if (header && /^Bearer\s+fwk_/i.test(header)) {
    const grant = options.grantOfKey(header.replace(/^Bearer\s+/i, '').trim());
    if (grant) return grant;
    message(req, res, 401, 'This sign-in key is not valid. Sign in again.');
    return undefined;
  }
  const account = options.gate.accountOf(req);
  const grant = account === null ? null : options.grantOfAccount(account);
  if (grant) return grant;
  // A browser without the author's cookie is handed over to sign in, even when it also sends the shared preview
  // password: behind an outer gate that asks for that password, every browser request carries it.
  const browser = String(req.headers.accept ?? '').includes('text/html');
  if (browser && account === null) {
    options.gate.handOver(req, res);
    return undefined;
  }
  if (sharedCredential(header)) {
    message(req, res, 403, 'The shared preview password does not name an author. Open the view from the browser extension or the dashboard.');
    return undefined;
  }
  message(req, res, 401, 'Sign in to see this view.');
  return undefined;
}

/** A core refusal as an HTTP answer, with its fixed text. */
function refused(req: IncomingMessage, res: ServerResponse, error: unknown): void {
  if (!(error instanceof CoreFailure)) throw error;
  const { category, message: text, retryable } = error.coreError;
  message(req, res, STATUS_OF[category] ?? 500, text, retryable ? { 'Retry-After': '10' } : {});
}

/** The request handler of `/_foliwake/view/…` on the preview host. */
export function createAuthorView(options: AuthorViewOptions) {
  return async function authorView(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') return message(req, res, 405, 'Only GET is allowed here.', { Allow: 'GET, HEAD' });
    const url = new URL(req.url ?? '/', 'http://preview.invalid');
    const target = parseViewPath(url.pathname);
    const site = options.previewSite(req.headers.host);
    // Branch hosts run the code a branch selects; it must never read sources as the visiting author.
    if (!target || !site || site.branchHost) return message(req, res, 404, 'There is no author view at this address.');
    const grant = grantOf(options, req, res);
    if (grant === undefined) return;
    const core = options.callerOf ? options.callerOf(grant) : createCaller(options.runtime, { grant });
    try {
      if (target.handle !== null) {
        const image = await core.authors.viewMedia({ site: site.id, document: target.document, handle: target.handle });
        return send(req, res, 200, { 'Content-Type': image.mediaType, 'Cache-Control': 'private, max-age=300' }, Buffer.from(image.bytes, 'base64'));
      }
      const tab = url.searchParams.get('tab');
      const input = { site: site.id, document: target.document, ...(tab ? { tab } : {}), ...(url.searchParams.has('fresh') ? { fresh: true } : {}) };
      const view = await core.authors.view(input);
      const headers = { 'Content-Type': 'text/html; charset=utf-8', 'X-Foliwake-View': view.rendered ? 'page' : 'problems', 'Server-Timing': `view;dur=${view.timings.totalMs}` };
      return send(req, res, 200, headers, view.html);
    } catch (error) {
      return refused(req, res, error);
    }
  };
}

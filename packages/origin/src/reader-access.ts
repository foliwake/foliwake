// Which version of a page a request gets. A page with closed blocks has two bodies in its release: the public one
// (`entry.body`) and the full one (`entry.full`). This is the only place that chooses between them, for the page and
// its `.plain.html`, GET and HEAD. Whenever anything is unsure the choice is the public version, or an error for a
// request with a grant.
//
// Live asks the site's provider who the reader is. An application server that has checked its own member sends a grant
// instead (reader-grant.ts): on a site with keys for grants it alone decides, and the provider is not asked. The answer
// is the full version, the only one, or a refusal, and never the public version in place of the full one.
//
// A preview looks at neither. With a password it is for authors, who get the full version, or with `?version=public`
// the guest's. Without one it has the public version only.
//
// Without a grant, a page without closed blocks is answered here at once: nothing is read and no provider is asked.
import type { IncomingMessage } from 'node:http';

import type { Digest } from '@foliwake/versioned-repository/canonical';
import type { ContentEntry } from '@foliwake/versioned-repository/foliwake-records';
import { Unavailable } from './errors.js';
import type { GrantRefusal } from './grant-refusals.js';
import type { HandlerState } from './handler-state.js';
import { siteSettingsOf } from './live-delivery.js';
import { readerHolds } from './reader-provider.js';
import { DIAGNOSTIC_HEADERS, type Exchange, NO_STORE_TEXT_HEADERS, diagnosticsPage, send } from './responses.js';
import { requestPathname } from './route-shapes.js';

const GRANT_HEADER = 'x-foliwake-grant';
const GRANT_RESULT_HEADER = 'X-Foliwake-Grant-Result';
const PER_READER_CACHING = { 'Cache-Control': 'private, no-store' };

/** The code a page is answered with. */
export interface ServingCode {
  id: string;
  release: { files: Record<string, string> };
}

interface VersionRequest {
  path: string;
  entry: ContentEntry;
  code: ServingCode;
}

interface ChosenBody {
  kind: 'body';
  /** null on a page that has one version. */
  name: 'public' | 'full' | null;
  body: Digest;
  /** Whether another reader may get another body at this address (versionHeaders). */
  perReader: boolean;
  /** When the reader's right to this body ends, in milliseconds since 1970; null: never. */
  until: number | null;
  /** What the answer to a grant says it is; null on a request without one. */
  grantResult: 'full' | 'single' | null;
}

/** An answer without a body of the page. */
type RefusedVersion =
  /** Preview only: this code does not declare the right of the page, so the pair cannot go live. */
  | { kind: 'undeclared'; right: string }
  /** Live only: the request has a grant that does not open this page. */
  | { kind: 'refused'; result: 'refused' | 'other-right' };

export type PageVersion = ChosenBody | RefusedVersion;

function readerAddress({ liveUrl }: HandlerState, { headers, url, socket }: IncomingMessage): string {
  const scheme = 'encrypted' in socket && socket.encrypted ? 'https' : 'http';
  return `${liveUrl ?? `${scheme}://${headers.host ?? 'localhost'}`}${url}`;
}

/**
 * Until when the live reader gets the full version; null: not at all. One log line says why a provider's answer could
 * not be used.
 */
async function opensUntil(state: HandlerState, { req }: Exchange, path: string, right: string): Promise<number | null> {
  if (!state.readers) return null;
  const { method = 'GET', headers } = req;
  const request = { site: state.site, method, url: readerAddress(state, req), headers };
  const { until, problem } = await readerHolds(state.readers, right, request);
  if (problem !== null) state.log(`[origin] ${path}: public version, ${problem}`);
  return until;
}

/** Whether this is a preview that only holders of its password see. */
export const isAuthorsPreview = ({ channel, authToken }: HandlerState): boolean => channel === 'preview' && !!authToken;

/** The version that the address of a preview asks for. Live never looks at it. */
function askedVersion({ req }: Exchange): 'public' | 'full' {
  const query = new URLSearchParams((req.url ?? '').split('?')[1]);
  return query.get('version') === 'public' ? 'public' : 'full';
}

async function declaresRight(state: HandlerState, code: ServingCode, right: string): Promise<boolean> {
  const { readers } = await siteSettingsOf(state, code.id, code.release);
  return readers?.right === right;
}

/**
 * The version for a request with a grant. The grant is checked before the page is looked at, so that a wrong key shows
 * on any page. Live code that does not declare the right opens nothing: the release is broken, and the answer is 503.
 */
async function grantedVersion(
  { verify, logRefusal }: NonNullable<HandlerState['grants']>,
  state: HandlerState,
  { req }: Exchange,
  { path, entry, code }: VersionRequest,
): Promise<PageVersion> {
  const refuse = (refusal: GrantRefusal): PageVersion => {
    logRefusal(path, refusal);
    return { kind: 'refused', result: refusal === 'other-right' ? 'other-right' : 'refused' };
  };
  const { right, problem } = await verify(req.headers[GRANT_HEADER], { site: state.site, path: requestPathname(req) });
  if (problem !== null) return refuse(problem);
  const { full } = entry;
  const granted = { kind: 'body', perReader: true, until: null } as const;
  if (full === undefined) return { ...granted, name: null, body: entry.body, grantResult: 'single' };
  if (full.right !== right) return refuse('other-right');
  if (!(await declaresRight(state, code, right))) {
    throw new Unavailable(`code ${code.id} does not declare the right of the closed blocks of ${path}`);
  }
  return { ...granted, name: 'full', body: full.body, grantResult: 'full' };
}

const ONE_VERSION = { kind: 'body', name: null, perReader: false, until: null, grantResult: null } as const;

export async function selectVersion(
  state: HandlerState,
  exchange: Exchange,
  request: VersionRequest,
): Promise<PageVersion> {
  const { path, entry, code } = request;
  if (state.grants !== null && exchange.req.headers[GRANT_HEADER] !== undefined) {
    return grantedVersion(state.grants, state, exchange, request);
  }
  const { full } = entry;
  if (full === undefined) return { ...ONE_VERSION, body: entry.body };
  const versionNamed = (name: 'public' | 'full', until: number | null = null): PageVersion => ({
    kind: 'body',
    name,
    body: name === 'full' ? full.body : entry.body,
    perReader: state.channel === 'live',
    until,
    grantResult: null,
  });
  const isDeclared = await declaresRight(state, code, full.right);
  if (state.channel === 'preview') {
    if (!isDeclared) return { kind: 'undeclared', right: full.right };
    return versionNamed(isAuthorsPreview(state) ? askedVersion(exchange) : 'public');
  }
  if (!isDeclared) {
    // Publication refuses such a pair, so a release that has it was not made by it.
    state.log(`[origin] ${path}: public version, code ${code.id} does not declare the right of its closed blocks`);
    return versionNamed('public');
  }
  const until = await opensUntil(state, exchange, path, full.right);
  return until === null ? versionNamed('public') : versionNamed('full', until);
}

/** The chosen version with its stored body. A right that ended while the body was read gives the public version. */
export async function readVersion(
  version: ChosenBody,
  entry: ContentEntry,
  read: (body: Digest) => Promise<Buffer>,
): Promise<{ version: ChosenBody; stored: Buffer }> {
  const stored = await read(version.body);
  if (version.until === null || version.until > Date.now()) return { version, stored };
  const open: ChosenBody = { ...version, name: 'public', body: entry.body, until: null };
  return { version: open, stored: await read(open.body) };
}

/** What the validator of a page adds for its version (addedValidator): nothing on a page that has one. */
export const versionAdded = ({ name }: { name: string | null }): { version?: string } =>
  name === null ? {} : { version: name };

/**
 * The headers of an answer with this version. When it depends on the reader, no cache keeps it. Its caller gives it no
 * validator and no cache tags, so a copy from another session, or from before the page had closed blocks, is never
 * confirmed with 304.
 */
export function versionHeaders(
  { perReader, grantResult }: Pick<ChosenBody, 'perReader' | 'grantResult'>,
  headers: Record<string, string>,
): Record<string, string> {
  if (!perReader) return headers;
  const { 'CDN-Cache-Control': _cdn, ...kept } = headers;
  const result: Record<string, string> = grantResult === null ? {} : { [GRANT_RESULT_HEADER]: grantResult };
  return { ...kept, ...PER_READER_CACHING, ...result };
}

/** The 409 of a preview whose code does not declare the right. `headers`: what names the preview and its code. */
function refuseUndeclaredRight(
  state: HandlerState,
  exchange: Exchange,
  { path, code, right }: { path: string; code: ServingCode; right: string },
  headers: Record<string, string>,
): void {
  state.log(`[origin] preview: ${path}: code ${code.id} does not declare the right ${right}`);
  const page = diagnosticsPage('Incompatible preview', [
    `This page has blocks with {access=${right}}, and code release ${code.id} does not declare that right.`,
    `Nothing was substituted: use code whose site.yaml has \`readers: { right: ${right} }\`.`,
  ]);
  send(state, exchange, 409, { ...DIAGNOSTIC_HEADERS, ...headers, 'X-Code-Release': code.id }, page);
}

/** The 403 of a grant. It says no more than its result: the reason is in the log. */
function refuseGrant(state: HandlerState, exchange: Exchange, result: string): void {
  const text = 'Forbidden\n';
  const headers = {
    ...NO_STORE_TEXT_HEADERS,
    ...PER_READER_CACHING,
    [GRANT_RESULT_HEADER]: result,
    'Content-Length': text.length,
  };
  send(state, exchange, 403, headers, text);
}

/** Answers a request that gets no version. `previewHeaders`: what names the preview and its code. */
export function refuseVersion(
  state: HandlerState,
  exchange: Exchange,
  { path, code, refused }: { path: string; code: ServingCode; refused: RefusedVersion },
  previewHeaders: Record<string, string>,
): void {
  if (refused.kind === 'refused') return refuseGrant(state, exchange, refused.result);
  return refuseUndeclaredRight(state, exchange, { path, code, right: refused.right }, previewHeaders);
}

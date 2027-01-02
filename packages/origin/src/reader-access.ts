// Which version of a page a request gets. A page with closed blocks has two bodies in its release: the public one
// (`entry.body`) and the full one (`entry.full`). This is the only place that chooses between them, for the page and
// its `.plain.html`, GET and HEAD. Whenever anything is unsure the choice is the public version.
//
// Live asks the site's provider. A preview never does. With a password it is for authors, who get the full version, or
// with `?version=public` the guest's. Without one it has the public version only.
//
// A page without closed blocks is answered here at once: nothing is read and no provider is asked.
import type { IncomingMessage } from 'node:http';

import type { Digest } from '@foliwake/versioned-repository/canonical';
import type { ContentEntry } from '@foliwake/versioned-repository/foliwake-records';
import type { HandlerState } from './handler-state.js';
import { siteSettingsOf } from './live-delivery.js';
import { readerHolds } from './reader-provider.js';
import { DIAGNOSTIC_HEADERS, type Exchange, diagnosticsPage, send } from './responses.js';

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
  name: 'public' | 'full' | null;
  body: Digest;
  perReader: boolean;
  until: number | null;
}

export type PageVersion =
  /**
   * `name`: null on a page that has one version. `perReader`: another reader may get another body at this address
   * (perReaderHeaders). `until`: when the reader's right to this body ends, in milliseconds since 1970; null: never.
   */
  | ChosenBody
  /** Preview only: this code does not declare the right of the page, so the pair cannot go live. */
  | { kind: 'undeclared'; right: string };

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

export async function selectVersion(
  state: HandlerState,
  exchange: Exchange,
  { path, entry, code }: VersionRequest,
): Promise<PageVersion> {
  const { full } = entry;
  if (full === undefined) return { kind: 'body', name: null, body: entry.body, perReader: false, until: null };
  const versionNamed = (name: 'public' | 'full', until: number | null = null): PageVersion => ({
    kind: 'body',
    name,
    body: name === 'full' ? full.body : entry.body,
    perReader: state.channel === 'live',
    until,
  });
  const { readers } = await siteSettingsOf(state, code.id, code.release);
  const isDeclared = readers?.right === full.right;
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
 * The headers of a live answer that depends on the reader: no cache keeps it. Its caller gives it no validator and no
 * cache tags, so a copy from another session, or from before the page had closed blocks, is never confirmed with 304.
 */
export function perReaderHeaders(headers: Record<string, string>): Record<string, string> {
  const { 'CDN-Cache-Control': _cdn, ...kept } = headers;
  return { ...kept, 'Cache-Control': 'private, no-store' };
}

/** The 409 of a preview whose code does not declare the right. `headers`: what names the preview and its code. */
export function refuseUndeclaredRight(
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

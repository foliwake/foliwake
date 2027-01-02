// Preview Markdown URLs: `<page path>.md` on the
// preview listener only. Page paths never contain a dot (content PATH_PATTERN), so a
// `.md` URL cannot shadow a page. `/index.md` names the root page `/` (409 when a real
// `/index` page exists too). Anything else ending in `.md` is not mapped.
import { type Digest, digestBytes, hexOf } from '@foliwake/versioned-repository/canonical';
import {
  MARKDOWN_DIGEST_PATTERN,
  MARKDOWN_TYPE,
  markdownKey,
} from '@foliwake/versioned-repository/foliwake-records';
import type { BranchRefRecord } from '@foliwake/release-formats/branches';
import {
  type RequestBranch,
  branchIdentityHeaders,
  readActiveBranchRef,
  unknownBranch,
} from './branch-hosts.js';
import { walkBranch } from './eligibility.js';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { entryAt, entryPathOf } from './pages.js';
import { isAuthorsPreview } from './reader-access.js';
import { readChannelRef, readContentRelease, readObject, readSiteRelease } from './release-reads.js';
import { type Exchange, answerNotPublished, ifNoneMatchListsEtag, send } from './responses.js';
import { PAGE_PATH } from './route-access.js';

const MARKDOWN_TEXT_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
};

const AMBIGUOUS_TEXT =
  'Ambiguous Markdown URL: /index.md could name the root page / or the page /index; ' +
  'both exist in this preview release, so neither is chosen.\n';

export function markdownPagePath(pathname: string): string | null {
  if (!pathname.endsWith('.md')) return null;
  const base = pathname.slice(0, -'.md'.length);
  return PAGE_PATH.test(base) ? base : null;
}

function notInReleaseText(entryPath: string, siteReleaseId: string): string {
  return (
    `No Markdown representation is stored for ${entryPath} in preview release ${siteReleaseId}. ` +
    'It was prepared before Markdown artifacts existed, its source exceeded 2 MiB, or the preview shows ' +
    'its live version without a matching prepared source. ' +
    'Update the preview of this page to produce it.\n'
  );
}

// The Markdown of a page with closed blocks holds them as its full version does.
function closedBlocksText(entryPath: string): string {
  return `${entryPath} has blocks with {access=…}, so its Markdown is served by a preview with a password only.\n`;
}

async function readMarkdownBytes(state: HandlerState, digest: Digest, entryPath: string): Promise<Buffer> {
  const cacheKey = `markdown:${digest}`;
  const cached = state.bodies.get(cacheKey);
  if (cached) return cached;
  const result = await readObject(state, markdownKey(digest));
  if (result.status !== 'ok') throw new Unavailable(`markdown ${digest} of ${entryPath} is missing`);
  if (digestBytes(result.body) !== digest) {
    throw new Unavailable(`markdown ${digest} of ${entryPath} failed its digest check`);
  }
  state.bodies.set(cacheKey, result.body);
  return result.body;
}

function artifactHeaders(releaseHeaders: Record<string, string>, etag: string): Record<string, string> {
  return {
    ...releaseHeaders,
    'Content-Type': MARKDOWN_TYPE,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    ETag: etag,
  };
}

// The pinned Markdown artifact of the page in the content release that refs/preview.json
// selects (the same snapshot the HTML of this host renders).
// Never a source read, sync or HTML conversion; bytes are digest-checked.
// `branchHeaders`: branch diagnostic headers on a branch host, null on the plain preview host.
// A bare release means the plain preview host's content and code pair, so a branch host does not name it.
async function serveMarkdown(
  state: HandlerState,
  exchange: Exchange,
  pagePath: string,
  branchHeaders: Record<string, string> | null,
): Promise<void> {
  const extraHeaders = branchHeaders ?? {};
  const siteRef = await readChannelRef(state);
  if (!siteRef) return answerNotPublished(state, exchange, extraHeaders);
  const siteRelease = await readSiteRelease(state, siteRef.site_release);
  const contentRelease = await readContentRelease(state, siteRelease.content_release);
  const releaseHeaders = {
    ...extraHeaders,
    ...(branchHeaders === null ? { 'X-Preview-Release': siteRef.site_release } : {}),
    'X-Content-Release': siteRelease.content_release,
    'X-Site-Generation': String(siteRef.generation),
  };
  const textHeaders = { ...MARKDOWN_TEXT_HEADERS, ...releaseHeaders };
  const entryPath = entryPathOf(contentRelease.entries, pagePath);
  if (entryPath === null) {
    const headers = { ...textHeaders, 'X-Markdown-Unavailable': 'ambiguous' };
    return send(state, exchange, 409, headers, AMBIGUOUS_TEXT);
  }
  const entry = entryAt(contentRelease.entries, entryPath);
  if (!entry) return send(state, exchange, 404, textHeaders, 'Not found\n');
  if (entry.full !== undefined && !isAuthorsPreview(state)) {
    const headers = { ...textHeaders, 'X-Markdown-Unavailable': 'closed-blocks' };
    return send(state, exchange, 404, headers, closedBlocksText(entryPath));
  }
  const digest = entry.markdown;
  if (digest === undefined) {
    const headers = { ...textHeaders, 'X-Markdown-Unavailable': 'not-in-release' };
    return send(state, exchange, 404, headers, notInReleaseText(entryPath, siteRef.site_release));
  }
  if (typeof digest !== 'string' || !MARKDOWN_DIGEST_PATTERN.test(digest)) {
    const contentReleaseId = siteRelease.content_release;
    throw new Unavailable(`entry ${entryPath} of ${contentReleaseId} has an invalid markdown digest`);
  }
  const etag = `"md-${hexOf(digest)}"`;
  const headers = artifactHeaders(releaseHeaders, etag);
  if (ifNoneMatchListsEtag(exchange.req.headers['if-none-match'], etag)) {
    return send(state, exchange, 304, headers, '');
  }
  const bytes = await readMarkdownBytes(state, digest, entryPath);
  send(state, exchange, 200, { ...headers, 'Content-Length': bytes.length }, bytes);
}

export async function serveMarkdownRoute(
  state: HandlerState,
  exchange: Exchange,
  pagePath: string,
  { host, label, hostName }: RequestBranch,
): Promise<void> {
  if (!host.explicit) return serveMarkdown(state, exchange, pagePath, null);
  // Branch host: the branch must exist exactly as for its HTML; the Markdown follows the
  // same preview content release (branch code never changes it).
  const branchRef = await readActiveBranchRef(state, label);
  if (!branchRef) return unknownBranch(state, exchange, host);
  await walkBranch(state, label, branchRef);
  const validated = branchRef as BranchRefRecord; // validated by walkBranch() above
  return serveMarkdown(state, exchange, pagePath, branchIdentityHeaders(validated, label, hostName));
}

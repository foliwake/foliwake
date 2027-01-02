// Plain HTML URLs (docs/contracts/plain-html-urls.md): `<page path>.plain.html` on the
// live and preview listeners answers the page's stored body blob, without the shell. Mapped like the
// Markdown URL: `/index.plain.html` names the root page `/` (409 when a real `/index` page exists too);
// anything else ending in `.plain.html` is not mapped. plain/2: a 200 or 304 names the code release
// the body is released with (`X-Code-Release`, also part of the ETag), so a consumer never runs a body
// with other code: the site release's code, or on a branch host the branch's selected code.
import { blocksHeaderValue } from '@foliwake/release-formats/blocks-entry';
import { cdnOrigin } from '@foliwake/release-formats/media-urls';
import { type Digest, canonicalBytes, sha256Hex } from '@foliwake/versioned-repository/canonical';
import type { ContentEntry, SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import { type RequestBranch, branchIdentityHeaders, readActiveBranchRef, unknownBranch } from './branch-hosts.js';
import { cacheTagHeader, pageTag } from './cache-tags.js';
import { ownBranchRef } from './eligibility.js';
import type { HandlerState } from './handler-state.js';
import { authoredLanguage } from './page-identity.js';
import { entryAt, entryPathOf, readPageBody } from './pages.js';
import { perReaderHeaders, readVersion, refuseUndeclaredRight, selectVersion, versionAdded } from './reader-access.js';
import {
  readChannelRef,
  readCodeRelease,
  readContentRelease,
  readOptionalDescriptor,
  readSelection,
  readSiteRelease,
} from './release-reads.js';
import {
  type Exchange,
  HTML_404_HEADERS,
  HTML_HEADERS,
  NOT_FOUND_PAGE,
  NO_STORE_TEXT_HEADERS,
  answerIncompatibleRelease,
  answerNotPublished,
  ifNoneMatchHits,
  send,
} from './responses.js';

// Version of the plain representation, part of its ETag ("p2-…").
export const PLAIN_VERSION = 'plain/2';
// Inert when opened as a document; once a consumer inserts the HTML into its own
// document, that document's rules apply instead.
const PLAIN_CSP = "default-src 'none'; img-src 'self'; sandbox";

// The policy of one plain body. A live body whose images a CDN resizes (`metadata.image_cdn`, site
// setting `media.resize: "cdn"`) lists that CDN's transform URLs in `srcset`, so its origin (scheme and
// host only, parsed by cdnOrigin; anything else is ignored) is allowed for images too. Preview never
// needs it: the preview listener serves those candidates as `/media/…` (readPageBody).
function plainCsp(channel: HandlerState['channel'], entry: ContentEntry): string {
  const cdn = channel === 'live' ? entry.metadata?.image_cdn : undefined;
  const parsed = cdn === undefined ? null : cdnOrigin(cdn);
  return parsed?.ok ? `default-src 'none'; img-src 'self' ${parsed.origin}; sandbox` : PLAIN_CSP;
}

const AMBIGUOUS_TEXT =
  'Ambiguous plain URL: /index.plain.html could name the root page / or the page /index; ' +
  'both exist in this release, so neither is chosen.\n';

/** What a plain response names besides the page: its code release and its release headers. */
interface PlainParts {
  /** The body sent: the public one, or the full one of a page with closed blocks. */
  body: Digest;
  /** Which version that is; null on a page that has one. */
  version: 'public' | 'full' | null;
  /** Its validator; null on an answer that depends on the reader, which gets no cache tags either. */
  etag: string | null;
  htmlContract: number;
  lang: string | null;
  codeRelease: string;
  releaseHeaders: Record<string, string>;
  /** X-Foliwake-Blocks of the code release, or nothing (codeReleaseHeaders). */
  codeHeaders: Record<string, string>;
}

function plainEtag(
  state: HandlerState,
  entry: ContentEntry,
  { body, version, htmlContract, lang, codeRelease }: Omit<PlainParts, 'etag' | 'releaseHeaders' | 'codeHeaders'>,
): string {
  // The authored language is part of the validator: it is sent as Content-Language, and a
  // 304 cannot remove a header a cache stored with the earlier 200 (RFC 9111 §4.3.4).
  const validator = {
    page_id: entry.page_id,
    body,
    media: entry.media,
    html_contract: htmlContract,
    lang,
    code_release: codeRelease,
    compose: PLAIN_VERSION,
    env: state.layout.env,
    // Two versions can have the same bytes: blocks for members and for everybody else that say the same.
    ...versionAdded({ name: version }),
  };
  return `"p2-${sha256Hex(canonicalBytes(validator))}"`;
}

const plainTags = (state: HandlerState, pagePath: string, ...named: string[]) =>
  cacheTagHeader(state.site, `${pagePath}.plain.html`, ...named);

function plainHeaders(
  state: HandlerState,
  { entry, pagePath }: { entry: ContentEntry; pagePath: string },
  { etag, htmlContract, lang, codeRelease, releaseHeaders, codeHeaders }: PlainParts,
): Record<string, string> {
  const caching =
    etag === null ? {} : { ETag: etag, ...plainTags(state, pagePath, pageTag(state.site, entry.page_id)) };
  return {
    ...HTML_HEADERS,
    ...caching,
    ...releaseHeaders,
    ...codeHeaders,
    ...(lang !== null ? { 'Content-Language': lang } : {}),
    'X-Code-Release': codeRelease,
    'X-Html-Contract': String(htmlContract),
    'X-Page-Id': entry.page_id,
    'X-Robots-Tag': 'noindex',
    'Content-Security-Policy': plainCsp(state.channel, entry),
  };
}

// What the code release tells an embedding app: the blocks entry of its descriptor
// (content-components.md §8.1) as X-Foliwake-Blocks. Records are immutable and cached, so
// this is no store read after the first one per code release. The ETag needs no change: it
// already names the code release. A missing or unreadable descriptor gives no header (logged once).
async function codeReleaseHeaders(
  state: HandlerState,
  codeReleaseId: string,
  codeRelease: { component_assets?: string | null },
): Promise<Record<string, string>> {
  const file = codeRelease.component_assets;
  if (!file) return {};
  const value = blocksHeaderValue(await readOptionalDescriptor(state, codeReleaseId, file));
  return value === null ? {} : { 'X-Foliwake-Blocks': value };
}

// The stored body blob of the page in the release this listener's channel reference selects, without
// the shell. Never a source read, a re-render or a lookup by a user-supplied digest; the body is
// digest-checked before any 200 or 304. Release checks are deliberately narrower than
// the page's: site and content release agree on html_contract, and on preview the
// named code release record does too. No shell, descriptor or component check — a
// body needs no code (an authenticated preview may serve the body of a page whose
// full page is 409). `branch`: on a branch host its diagnostic headers and selected code release,
// null on the plain preview host and on live (the site release's code). A bare release means the
// plain preview host's content and code pair, so a branch host does not name it.
async function servePlain(
  state: HandlerState,
  exchange: Exchange,
  pagePath: string,
  branch: { headers: Record<string, string>; codeRelease: string } | null,
  pinnedRef?: SiteRefRecord,
): Promise<void> {
  const isPreview = state.channel === 'preview';
  const extraHeaders = branch?.headers ?? {};
  const siteRef = pinnedRef ?? (await readChannelRef(state));
  if (!siteRef) return answerNotPublished(state, exchange, extraHeaders);
  const siteRelease = await readSiteRelease(state, siteRef.site_release);
  const codeReleaseId = branch?.codeRelease ?? siteRelease.code_release;
  const [contentRelease, codeRelease] = await Promise.all([
    readContentRelease(state, siteRelease.content_release),
    readCodeRelease(state, codeReleaseId),
  ]);
  const namesRelease = isPreview && branch === null;
  const releaseHeaders: Record<string, string> = {
    ...extraHeaders,
    'X-Site-Generation': String(siteRef.generation),
    ...(namesRelease ? { 'X-Preview-Release': siteRef.site_release } : {}),
  };
  const entryPath = entryPathOf(contentRelease.entries, pagePath);
  if (entryPath === null) {
    const tags = plainTags(state, pagePath);
    const headers = { ...NO_STORE_TEXT_HEADERS, ...releaseHeaders, ...tags, 'X-Plain-Unavailable': 'ambiguous' };
    return send(state, exchange, 409, headers, AMBIGUOUS_TEXT);
  }
  const entry = entryAt(contentRelease.entries, entryPath);
  if (!entry) {
    const headers = { ...HTML_404_HEADERS, ...releaseHeaders, ...plainTags(state, pagePath) };
    return send(state, exchange, 404, headers, NOT_FOUND_PAGE);
  }
  const versions = new Set([
    siteRelease.html_contract,
    contentRelease.html_contract,
    ...(isPreview ? [codeRelease.html_contract] : []),
  ]);
  if (versions.size !== 1) {
    state.log(`[origin] html_contract mismatch in ${siteRef.site_release} (plain body): ${[...versions].join(', ')}`);
    return answerIncompatibleRelease(state, exchange);
  }
  const code = { id: codeReleaseId, release: codeRelease };
  const chosen = await selectVersion(state, exchange, { path: entryPath, entry, code });
  if (chosen.kind === 'undeclared') {
    const headers = { ...releaseHeaders, 'X-Plain-Unavailable': 'undeclared-right' };
    return refuseUndeclaredRight(state, exchange, { path: entryPath, code, right: chosen.right }, headers);
  }
  const { version, stored: body } = await readVersion(chosen, entry, (digest) => readPageBody(state, entry, digest));
  const htmlContract = contentRelease.html_contract;
  const lang = authoredLanguage(entry);
  const parts = { body: version.body, version: version.name, htmlContract, lang, codeRelease: codeReleaseId };
  const etag = version.perReader ? null : plainEtag(state, entry, parts);
  const codeHeaders = await codeReleaseHeaders(state, codeReleaseId, codeRelease);
  const pageHeaders = plainHeaders(state, { entry, pagePath }, { ...parts, etag, releaseHeaders, codeHeaders });
  const headers = version.perReader ? perReaderHeaders(pageHeaders) : pageHeaders;
  if (etag !== null && ifNoneMatchHits(exchange.req.headers['if-none-match'], etag)) {
    return send(state, exchange, 304, headers, '');
  }
  send(state, exchange, 200, { ...headers, 'Content-Length': body.length }, body);
}

export async function servePlainRoute(
  state: HandlerState,
  exchange: Exchange,
  pagePath: string,
  { host, label, hostName }: RequestBranch,
  pinnedRef?: SiteRefRecord,
): Promise<void> {
  if (!host.explicit) return servePlain(state, exchange, pagePath, null, pinnedRef);
  // Branch host: the branch must exist and not be retired, checked by a fresh read of its
  // reference, never branchExists() (cached positives). The body is named with the branch's current
  // selected code, read from its selection; not walkBranch() (the selection history).
  const found = await readActiveBranchRef(state, label);
  if (!found) return unknownBranch(state, exchange, host);
  const branchRef = ownBranchRef(label, found);
  const { code_release: codeRelease } = await readSelection(state, label, branchRef.selection);
  return servePlain(state, exchange, pagePath, {
    headers: branchIdentityHeaders(branchRef, label, hostName),
    codeRelease,
  });
}

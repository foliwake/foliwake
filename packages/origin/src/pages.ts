// Ordinary pages: the release a request is pinned to, composed with its code.
import { type Digest, canonicalBytes, sha256Hex } from '@foliwake/versioned-repository/canonical';
import { type ContentEntry, type SiteRefRecord, entryDigest } from '@foliwake/versioned-repository/foliwake-records';
import type { ComponentDescriptor } from '@foliwake/release-formats/descriptor';
import { previewMediaUrls } from '@foliwake/release-formats/media-urls';
import { COMPOSE_VERSION, composeReleasePage, headValidator } from '@foliwake/release-formats/release-page';
import type { ShellRecord } from '@foliwake/release-formats/shell';
import { isFragmentPage } from '@foliwake/release-formats/site-chrome';
import { type TemplateProblem, type TemplateRegistry, entryTemplateProblems } from '@foliwake/release-formats/templates';
import { NotFound } from './errors.js';
import { PREFIX_SCHEMA } from '@foliwake/release-formats/redirect-object';
import { serveLookup } from './lookup-routes.js';
import { answerRedirect } from './redirect-route.js';
import { isRobotsRoute, serveRobots } from './robots-route.js';
import { cacheTagHeader, pageTag } from './cache-tags.js';
import {
  NO_LANGUAGES,
  type PageLanguages,
  languagesAdded,
  livePageLanguages,
  previewPageLanguages,
} from './language-links.js';
import type { HandlerState } from './handler-state.js';
import { type PageChrome, chromePriorityAdded, chromeValidator, fragmentEntries, pageChromeOf } from './page-chrome.js';
import { addedValidator, pageIdentityHeaders, pageRobotsHeaders } from './page-identity.js';
import {
  type ServingCode,
  readVersion,
  refuseVersion,
  selectVersion,
  versionAdded,
  versionHeaders,
} from './reader-access.js';
import {
  type PageDelivery,
  ROOT_DELIVERY,
  codeBaseOf,
  deliveredBody,
  livePageDelivery,
  pageCspHeader,
  siteSettingsOf,
} from './live-delivery.js';
import {
  readBody,
  readChannelRef,
  readCodeRelease,
  readContentRelease,
  readDescriptor,
  readOptionalDescriptor,
  readShell,
  readSiteRelease,
  readTemplates,
} from './release-reads.js';
import {
  DIAGNOSTIC_HEADERS,
  type Exchange,
  HTML_404_HEADERS,
  HTML_HEADERS,
  NOT_FOUND_PAGE,
  answerIncompatibleRelease,
  answerNotPublished,
  diagnosticsPage,
  ifNoneMatchListsEtag,
  send,
} from './responses.js';

type PageEntries = Record<string, ContentEntry>;

/** Everything a composed page response is made of. */
export interface PageParts {
  /** The page path the response is for. */
  path: string;
  entry: ContentEntry;
  /** Every entry of the page's content release: its chrome fragments come from there. */
  entries: PageEntries;
  code: ServingCode;
  shell: ShellRecord;
  htmlContract: number;
  extraHeaders: Record<string, string>;
  siteRef: SiteRefRecord;
  descriptor: unknown;
  templates: unknown;
  /** Absent: ROOT_DELIVERY. */
  delivery?: PageDelivery;
  /** What a page that is one of several languages is sent with (language-links.ts); absent: nothing. */
  languages?: PageLanguages;
}

export function entryAt(entries: PageEntries, path: string): ContentEntry | null {
  return Object.hasOwn(entries, path) ? entries[path] : null;
}

/**
 * The entry a `.md` or `.plain.html` URL names: `/index.*` names the root page `/` unless a real
 * `/index` page exists; null when both exist, which neither representation chooses between.
 */
export function entryPathOf(entries: PageEntries, pagePath: string): string | null {
  if (pagePath !== '/index') return pagePath;
  const hasRoot = Object.hasOwn(entries, '/');
  const hasIndex = Object.hasOwn(entries, '/index');
  if (hasRoot && hasIndex) return null;
  return hasIndex ? pagePath : '/';
}

function pageEtag(
  state: HandlerState,
  { entry, code, htmlContract, delivery, shell }: PageParts,
  chrome: PageChrome,
  added: Record<string, unknown>,
): string {
  const validator = {
    entry: entryDigest(entry, htmlContract),
    code: code.id,
    compose: COMPOSE_VERSION,
    env: state.layout.env,
    // The site's address is not in the release: a page that names it changes when it does.
    ...(delivery?.canonicalUrl ? { canonical: delivery.canonicalUrl } : {}),
    // The fragments are composed per request, so an edit of one changes every page that shows it.
    ...chromeValidator(chrome),
    // Icons and the social preview are composed per request from the shell and the entry.
    ...headValidator(shell, entry),
    ...addedValidator({ ...added, ...chromePriorityAdded(chrome) }),
  };
  return `"h1-${sha256Hex(canonicalBytes(validator))}"`;
}

/**
 * A page body as this channel serves it. Preview serves the CDN image URLs of an
 * entry whose images a CDN resizes (`metadata.image_cdn`) as the engine's own
 * `/media/…` paths: the media host serves live images only
 * (@foliwake/release-formats/media-urls). Any other body is served as stored. `digest`: the chosen version of the
 * page (reader-access.ts); absent: the public one.
 */
export async function readPageBody(
  state: HandlerState,
  entry: ContentEntry,
  digest: Digest = entry.body,
): Promise<Buffer> {
  const body = await readBody(state, digest);
  const cdn = entry.metadata.image_cdn;
  return state.channel === 'preview' && typeof cdn === 'string' ? previewMediaUrls(body, cdn, entry.media) : body;
}

/** The page's chrome, each fragment body delivered as the page's own body is. */
function readChrome(state: HandlerState, parts: PageParts, delivery: PageDelivery): Promise<PageChrome> {
  const { shell, entry, entries, siteRef } = parts;
  const readFragment = async (fragment: ContentEntry) => deliveredBody(delivery, await readPageBody(state, fragment));
  return pageChromeOf(state, { shell, entry, entries, siteRef }, readFragment);
}

export async function respondPage(state: HandlerState, exchange: Exchange, parts: PageParts): Promise<void> {
  const { path, entry, code, shell, htmlContract, extraHeaders, siteRef, descriptor, templates } = parts;
  const chosen = await selectVersion(state, exchange, parts);
  if (chosen.kind !== 'body') return refuseVersion(state, exchange, { path, code, refused: chosen }, extraHeaders);
  const { version, stored } = await readVersion(chosen, entry, (digest) => readPageBody(state, entry, digest));
  const delivery = parts.delivery ?? ROOT_DELIVERY;
  const body = deliveredBody(delivery, stored);
  const chrome = await readChrome(state, parts, delivery);
  const codeBase = codeBaseOf(delivery, code.id);
  const robots = pageRobotsHeaders(entry);
  const languages = parts.languages ?? NO_LANGUAGES;
  const added = { ...robots, ...languagesAdded(languages), ...versionAdded(version) };
  const etag = version.perReader ? null : pageEtag(state, parts, chrome, added);
  const tags = version.perReader ? {} : cacheTagHeader(state.site, path, pageTag(state.site, entry.page_id));
  const pageHeaders = {
    ...HTML_HEADERS,
    ...(etag === null ? {} : { ETag: etag }),
    ...tags,
    ...pageCspHeader(delivery, codeBase, [entry, ...fragmentEntries(chrome)]),
    'X-Site-Generation': String(siteRef.generation),
    // The entry digest of the ETag covers page_id and metadata.lang, so a 304 carries the same identity.
    ...pageIdentityHeaders(entry),
    ...robots,
    ...extraHeaders,
  };
  const headers = versionHeaders(version, pageHeaders);
  if (etag !== null && ifNoneMatchListsEtag(exchange.req.headers['if-none-match'], etag)) {
    return send(state, exchange, 304, headers, '');
  }
  const { env } = state.layout;
  const { canonicalUrl, assetPrefix } = delivery;
  const page = { entry, codeBase, shell, htmlContract, body, env, descriptor, templates, canonicalUrl, assetPrefix };
  const html = composeReleasePage({ ...page, chrome: chrome.html, ...languages });
  send(state, exchange, 200, { ...headers, 'Content-Length': Buffer.byteLength(html) }, html);
}

function refuseUndeclaredComponents(
  state: HandlerState,
  exchange: Exchange,
  codeReleaseId: string,
  missing: string[],
): void {
  state.log(`[origin] preview: code ${codeReleaseId} lacks component(s) ${missing.join(', ')}`);
  const headers = { ...DIAGNOSTIC_HEADERS, 'X-Code-Release': codeReleaseId };
  const page = diagnosticsPage('Incompatible preview', [
    `This preview page uses component(s) ${missing.join(', ')}, which code release ${codeReleaseId} does not declare.`,
    'Nothing was substituted: preview it on a branch whose selected code declares them (foliwake branch update <branch>).',
  ]);
  send(state, exchange, 409, headers, page);
}

function refuseTemplateProblems(
  state: HandlerState,
  exchange: Exchange,
  codeReleaseId: string,
  problems: readonly TemplateProblem[],
): void {
  state.log(`[origin] preview: code ${codeReleaseId}: ${problems.map(({ code }) => code).join(', ')}`);
  const headers = { ...DIAGNOSTIC_HEADERS, 'X-Code-Release': codeReleaseId };
  const page = diagnosticsPage('Incompatible preview', [
    `This preview page does not fit the templates of code release ${codeReleaseId}.`,
    ...problems.map(({ code, message }) => `${code}: ${message}`),
    'Nothing was substituted: preview it on a branch whose selected code fits (foliwake branch update <branch>).',
  ]);
  send(state, exchange, 409, headers, page);
}

// Live needs the registry only to compose a page that names a template. Preview always
// validates the pair, since a page naming none can be on a path a template now claims.
async function readPageTemplates(
  state: HandlerState,
  codeReleaseId: string,
  codeRelease: Parameters<typeof readTemplates>[2],
  entry: ContentEntry,
): Promise<TemplateRegistry | null> {
  if (state.channel === 'live' && entry.metadata?.template === undefined) return null;
  return readTemplates(state, codeReleaseId, codeRelease);
}

async function readPageDescriptor(
  state: HandlerState,
  codeReleaseId: string,
  descriptorFile: string | null | undefined,
  usedComponents: readonly string[],
): Promise<Partial<ComponentDescriptor> | null> {
  if (!descriptorFile) return null;
  if (state.channel === 'preview') return readDescriptor(state, codeReleaseId, descriptorFile);
  // Live reads the descriptor only for the shell's component stylesheet links, so a
  // page that uses no components never reads it, and a broken one only drops the links.
  if (usedComponents.length === 0) return null;
  return readOptionalDescriptor(state, codeReleaseId, descriptorFile);
}

async function readPageReleases(state: HandlerState, siteRef: SiteRefRecord) {
  const siteRelease = await readSiteRelease(state, siteRef.site_release);
  const [contentRelease, codeRelease] = await Promise.all([
    readContentRelease(state, siteRelease.content_release),
    readCodeRelease(state, siteRelease.code_release),
  ]);
  return { siteRelease, contentRelease, codeRelease };
}

export async function servePage(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  pinnedRef?: SiteRefRecord,
): Promise<void> {
  const siteRef = pinnedRef ?? (await readChannelRef(state));
  if (!siteRef) return answerNotPublished(state, exchange);
  const readsBefore = state.readsBegun;
  const releases = await readPageReleases(state, siteRef);
  const entry = entryAt(releases.contentRelease.entries, pathname);
  if (!entry) {
    const served = { ref: siteRef, release: releases.siteRelease, readsBefore };
    if (await serveLookup(state, exchange, pathname, served)) return;
    const previewHeaders = state.channel === 'preview'
      ? { 'X-Preview-Release': siteRef.site_release, 'X-Code-Release': releases.siteRelease.code_release }
      : undefined;
    // The robots.txt of the live code comes before any redirect, an older one from this address too.
    if (isRobotsRoute(state, pathname, releases.codeRelease)) {
      return serveRobots(state, exchange, siteRef, releases.siteRelease, releases.codeRelease);
    }
    if (await answerRedirect(state, exchange, pathname, siteRef, releases, previewHeaders)) return;
    if (pathname.includes('%')) throw new NotFound();
    const prefixes = releases.siteRelease.redirects?.format === PREFIX_SCHEMA;
    return answerPageNotFound(state, exchange, pathname, siteRef, prefixes);
  }
  return serveEntry(state, exchange, siteRef, releases, pathname, entry);
}

export function answerPageNotFound(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  siteRef: SiteRefRecord,
  prefixes = false,
): void {
  const tags = prefixes ? {} : cacheTagHeader(state.site, pathname);
  // No lookup result, permission or target existence influences the cache policy.
  const cache = prefixes ? { 'Cache-Control': 'no-store', 'CDN-Cache-Control': 'no-store' } : {};
  const headers = { ...HTML_404_HEADERS, ...tags, ...cache, 'X-Site-Generation': String(siteRef.generation) };
  send(state, exchange, 404, headers, NOT_FOUND_PAGE);
}

async function serveEntry(
  state: HandlerState,
  exchange: Exchange,
  siteRef: SiteRefRecord,
  { siteRelease, contentRelease, codeRelease }: Awaited<ReturnType<typeof readPageReleases>>,
  pathname: string,
  entry: ContentEntry,
): Promise<void> {
  const codeReleaseId = siteRelease.code_release;
  const shell = await readShell(state, codeReleaseId, codeRelease.shell);
  // A chrome fragment is part of other pages, not a page of its own (its .plain.html stays).
  if (isFragmentPage(shell.chrome, contentRelease.entries, pathname)) {
    return answerPageNotFound(state, exchange, pathname, siteRef);
  }
  const versions = new Set([
    siteRelease.html_contract,
    contentRelease.html_contract,
    codeRelease.html_contract,
    shell.html_contract,
  ]);
  if (versions.size !== 1) {
    state.log(`[origin] html_contract mismatch in ${siteRef.site_release}: ${[...versions].join(', ')}`);
    return answerIncompatibleRelease(state, exchange);
  }
  const usedComponents = entry.metadata?.components ?? [];
  const descriptorFile = codeRelease.component_assets;
  const descriptor = await readPageDescriptor(state, codeReleaseId, descriptorFile, usedComponents);
  // The plain preview host pairs the preview content with the code recorded in
  // its site release (the live code it was saved against). Preview content may use a
  // component that only branch code has so far; refuse such
  // a pair as the branch path does instead of serving a page without its code.
  if (state.channel === 'preview' && descriptorFile) {
    const declared = descriptor?.components ?? {};
    const missing = usedComponents.filter((name) => !Object.hasOwn(declared, name));
    if (missing.length > 0) return refuseUndeclaredComponents(state, exchange, codeReleaseId, missing);
  }
  const templates = await readPageTemplates(state, codeReleaseId, codeRelease, entry);
  if (state.channel === 'preview') {
    const problems = entryTemplateProblems(pathname, entry, templates);
    if (problems.length > 0) return refuseTemplateProblems(state, exchange, codeReleaseId, problems);
  }
  // Preview (author review view, option A): name the exact pair this page renders — the
  // preview site release (what `publish --expect` binds) and its code release.
  const extraHeaders: Record<string, string> = state.channel === 'preview'
    ? { 'X-Preview-Release': siteRef.site_release, 'X-Code-Release': codeReleaseId }
    : {};
  const settings = state.channel === 'live' ? await siteSettingsOf(state, codeReleaseId, codeRelease) : null;
  const delivery = settings === null ? ROOT_DELIVERY : livePageDelivery(state, settings, pathname);
  const linked = { path: pathname, entries: contentRelease.entries, codeReleaseId, chrome: shell.chrome };
  const languages =
    settings === null
      ? previewPageLanguages(shell.languages, linked)
      : await livePageLanguages(state, settings, linked);
  return respondPage(state, exchange, {
    path: pathname,
    entry,
    entries: contentRelease.entries,
    code: { id: codeReleaseId, release: codeRelease },
    shell,
    htmlContract: contentRelease.html_contract,
    extraHeaders,
    siteRef,
    descriptor,
    templates,
    delivery,
    languages,
  });
}

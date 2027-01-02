// `GET /api/sites/:id/pages/:pageId/compare?preview=<sr>` (admin redesign,
// gap map C1): the STORED live and prepared (preview) versions of one page,
// as plain text, so the page drawer can show what a publication would change.
// Reads only fixed keys of the site's bucket: the two refs, the release
// records they name (as `GET …/release` does, src/admin/release.ts) and the
// page's body blob in each channel, verified against the digest its content
// release records. Never a source, a CMS or the current upstream document.
//
// The body is a rendered HTML fragment; only text extracted here leaves the
// server (never HTML), capped per side. `preview` pins the reviewed preview:
// a different current preview is refused (409 PREVIEW_CHANGED), so the drawer
// never shows a version other than the one being reviewed.
import { SITE_RELEASE_PATTERN } from '../history/chain.js';
import { digestBytes } from '../shared/canonical.js';
import { assertCredentials, type Site } from '../sites/config.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';
import { abortableStore, describeFailure } from './checks.js';
import { isObject } from './config-file.js';
import { ApiError } from './errors.js';
import { type Entry, sameEntry } from './release-entry.js';
import { type Channel, channel } from './release.js';

/** Bytes of extracted text returned per side (UTF-8); longer text is cut and flagged. */
export const COMPARE_TEXT_MAX_BYTES = 256 * 1024;
const DIGEST = /^sha256:([0-9a-f]{64})$/;

/** What the comparison shows of one stored body. */
export interface CompareBody {
  /** Plain text of the stored body (tags, scripts and styles removed; paragraphs separated by a blank line). */
  text: string;
  truncated: boolean;
  /** Size of the stored body in bytes. */
  bytes: number;
  /** One line per section of a `blocks-v3` page: the text alone cannot show them. Absent with no sections. */
  sections?: string[];
}

export interface CompareSide extends CompareBody {
  release: string;
  path: string;
  title: string | null;
  description: string | null;
  /** Only on a page with closed blocks: its version for the readers who hold `right`; `text` is the public one. */
  full?: CompareBody & { right: string };
}

export interface PageComparison {
  pageId: string;
  preview: CompareSide | null;
  live: CompareSide | null;
  /** Both exist with the same path, body, metadata and media (the release view's `same`). */
  same: boolean;
}

// ---------------------------------------------------------------- text

const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', shy: '' };

function decodeEntities(text: string): string {
  return text.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z]{2,8});/g, (match, name: string) => {
    if (name.startsWith('#')) {
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      // NUL, surrogates and out-of-range code points become U+FFFD (as an HTML parser does).
      if (!Number.isFinite(code) || code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
      return code === 0x2028 || code === 0x2029 ? ' ' : String.fromCodePoint(code);
    }
    return Object.hasOwn(NAMED, name) ? (NAMED[name] as string) : match;
  });
}

// Elements whose boundaries separate paragraphs; <br> is a line break.
const BLOCK = 'address|article|aside|blockquote|dd|details|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|thead|tfoot|tr|ul';

// A <section> start tag. Section property values are literal, so one may hold `>` inside its quotes.
const SECTION_START_TAG = /<section\b((?:[^>"]|"[^"]*")*)>/gi;
const TAG_ATTRIBUTE = /([a-z][a-z0-9-]*)(?:="([^"]*)")?/g;
const SECTION_PROPERTY_PREFIX = 'data-section-';

function sectionProperties(attributes: string): string[] {
  const properties: string[] = [];
  for (const [, name, value = ''] of attributes.matchAll(TAG_ATTRIBUTE)) {
    const decoded = decodeEntities(value);
    if (name === 'id') properties.push(`id ${decoded}`);
    else if (name.startsWith(SECTION_PROPERTY_PREFIX)) properties.push(`${name.slice(SECTION_PROPERTY_PREFIX.length)} ${decoded}`);
  }
  return properties;
}

/** One line per page section of an HTML fragment: plain text cannot show its wrappers or their properties. */
export function sectionSummary(html: string): string[] {
  const summary: string[] = [];
  for (const [, attributes] of html.matchAll(SECTION_START_TAG)) {
    if (!/\sdata-section(?=[\s=]|$)/.test(attributes)) continue;
    const properties = sectionProperties(attributes);
    const label = `Section ${summary.length + 1}`;
    summary.push(properties.length > 0 ? `${label}: ${properties.join(', ')}` : label);
  }
  return summary;
}

/**
 * Plain text of an HTML fragment for display as text (never as HTML):
 * comments, scripts, styles and templates removed, tags stripped, basic
 * entities decoded, whitespace collapsed, paragraph breaks kept as "\n\n".
 */
export function htmlToText(html: string): string {
  // U+2028/U+2029 mark line and paragraph breaks below; any in the input are plain spaces.
  let s = html.replace(/[\u2028\u2029]/g, ' ').replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
  s = s.replace(/<(script|style|template|noscript|svg|math)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
  s = s.replace(/<br\b[^>]*>/gi, '\u2028');
  s = s.replace(SECTION_START_TAG, '\u2029');
  s = s.replace(new RegExp(`</?(?:${BLOCK})\\b[^>]*>`, 'gi'), '\u2029');
  s = s.replace(/<(?:td|th)\b[^>]*>/gi, ' ');
  s = s.replace(/<\/?[A-Za-z][^>]*>/g, '');
  s = decodeEntities(s);
  s = s.replace(/[^\S\u2028\u2029]+/g, ' ');
  // `(?<!\n)`: a long run of empty lines inside a paragraph is not retried from each line break.
  const paragraphs = s
    .split('\u2029')
    .map((p) =>
      p
        .split('\u2028')
        .map((line) => line.trim())
        .join('\n')
        .replace(/^\n+|(?<!\n)\n+$/g, ''),
    )
    .filter((p) => p !== '');
  return paragraphs.join('\n\n');
}

/** `text` cut to at most `max` UTF-8 bytes, never inside a character. */
export function capText(text: string, max = COMPARE_TEXT_MAX_BYTES): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return { text, truncated: false };
  let end = max;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1; // back to a character boundary
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

// ---------------------------------------------------------------- reads

const metaText = (entry: Entry, field: 'title' | 'description'): string | null => {
  const value = isObject(entry.metadata) ? entry.metadata[field] : null;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
};

type ChannelName = 'live' | 'preview';

async function storedBody(store: Store, name: ChannelName, pagePath: string, digest: string): Promise<CompareBody> {
  const damaged = (message: string) => new ApiError(500, 'INTEGRITY', message);
  const hex = DIGEST.exec(digest)?.[1];
  if (!hex) throw damaged(`The ${name} content release records no valid body digest for ${pagePath}.`);
  const key = `${name === 'preview' ? 'preview/' : ''}blobs/sha256/${hex}`;
  const got = await createRawReader(store).readObjectRaw(key);
  if (got.status !== 'ok') throw damaged(`The stored ${name} body of ${pagePath} is missing from storage.`);
  if (digestBytes(got.body) !== digest) {
    throw damaged(`The stored ${name} body of ${pagePath} failed its digest check.`);
  }
  const html = got.body.toString('utf8');
  const { text, truncated } = capText(htmlToText(html));
  const sections = sectionSummary(html);
  return { text, truncated, bytes: got.body.length, ...(sections.length > 0 ? { sections } : {}) };
}

interface FoundPage {
  path: string;
  entry: Entry;
}

async function side(store: Store, name: ChannelName, ch: Channel, { path, entry }: FoundPage): Promise<CompareSide> {
  const body = await storedBody(store, name, path, entry.body);
  const title = metaText(entry, 'title');
  const description = metaText(entry, 'description');
  const facts = { release: ch.release, path, title, description, ...body };
  if (entry.full === undefined) return facts;
  const { right, body: digest } = isObject(entry.full) ? entry.full : {};
  if (typeof right !== 'string' || typeof digest !== 'string') {
    throw new ApiError(500, 'INTEGRITY', `The ${name} content release records no valid full version for ${path}.`);
  }
  return { ...facts, full: { right, ...(await storedBody(store, name, path, digest)) } };
}

/** The stored live and preview versions of one page (C1). */
export async function comparePage(site: Site, pageId: string, { expectedPreview, signal, timeoutMs }: { expectedPreview: string | null; signal: AbortSignal; timeoutMs: number }): Promise<PageComparison> {
  if (expectedPreview !== null && !SITE_RELEASE_PATTERN.test(expectedPreview)) throw new ApiError(400, 'BAD_REQUEST', 'Malformed preview release ID.');
  if (site.missingCredentials.length) throw new ApiError(422, 'CREDENTIALS_MISSING', `Credential variable(s) ${site.missingCredentials.join(', ')} not set on the server; the bucket was not read.`);
  assertCredentials({ file: '' }, site);
  const store = abortableStore(site.store, signal, timeoutMs);
  const unavailable = (error: unknown): ApiError => {
    if (error instanceof ApiError) return error;
    if (signal.aborted) return new ApiError(503, 'STORE_UNAVAILABLE', `The bucket did not answer within ${timeoutMs} ms; the reads were stopped.`);
    if (error instanceof StoreError) return new ApiError(503, 'STORE_UNAVAILABLE', describeFailure(error));
    // Unreadable refs or release records (not JSON, no entries): the stored version cannot be shown.
    return new ApiError(500, 'INTEGRITY', describeFailure(error));
  };
  try {
    return await compareStoredPage(store, pageId, expectedPreview);
  } catch (error) {
    throw unavailable(error);
  }
}

/** The comparison over an open store. */
export async function compareStoredPage(store: Store, pageId: string, expectedPreview: string | null): Promise<PageComparison> {
  const preview = await channel(store, 'preview');
  if (expectedPreview !== null && (preview?.release ?? null) !== expectedPreview) {
    throw new ApiError(409, 'PREVIEW_CHANGED', 'The preview changed since this page was reviewed; reload the page list.', { currentRelease: preview?.release ?? null });
  }
  const live = await channel(store, 'live');
  const inPreview = preview?.entries.get(pageId) ?? null;
  const inLive = live?.entries.get(pageId) ?? null;
  if (!inPreview && !inLive) throw new ApiError(404, 'PAGE_UNKNOWN', `There is no page "${pageId}" in the current preview or live.`);
  return {
    pageId,
    preview: preview && inPreview ? await side(store, 'preview', preview, inPreview) : null,
    live: live && inLive ? await side(store, 'live', live, inLive) : null,
    same: !!inPreview && !!inLive && inPreview.path === inLive.path && sameEntry(inPreview.entry, inLive.entry),
  };
}

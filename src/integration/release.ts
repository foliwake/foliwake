// Reads of ONE fixed preview site release: the review target is
// built from it and the review route serves it. Only immutable records and
// digest-checked bodies are read; the mutable refs/preview.json is never
// consulted here.
import { verifiedCodeSettings } from '@foliwake/release-formats/site-settings';
import { publicCodeFile } from '@foliwake/origin/asset-urls';
import { type ChromeHtml, pageChromePaths, readPageChrome } from '@foliwake/release-formats/site-chrome';
import { TEMPLATES_FILE } from '@foliwake/release-formats/templates';
import type { ShellRecord } from '../publish/code.js';
import {
  type CodeReleaseRecord,
  type ContentEntry,
  type ContentReleaseRecord,
  type PlacedEntry,
  type SiteReleaseRecord,
  PREVIEW_PREFIX,
  findEntry,
  trustRecord,
} from '../publish/records.js';
import { type Digest, digestBytes, hexOf } from '../shared/canonical.js';
import type { Store } from '../store/types.js';
import { type RawRecordResult, createRawReader } from '@foliwake/versioned-repository/foliwake-records';

const SITE_RELEASE = /^sr_[0-9a-f]{32}$/;

export class ReleaseReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseReadError';
  }
}

// A record read through the raw reader (one GET; StoreError propagates): missing or not JSON →
// ReleaseReadError (the SyntaxError is dropped, as before); otherwise the parsed value, unchecked.
async function readJson(read: Promise<RawRecordResult>): Promise<unknown> {
  const result = await read;
  if (result.status === 'missing') throw new ReleaseReadError(`${result.key} is missing from the store`);
  if (result.status === 'invalid-json') throw new ReleaseReadError(`${result.key} is not valid JSON`);
  return result.value;
}

export interface PreviewRelease {
  siteRelease: string;
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
  cd: CodeReleaseRecord;
}

/** The records of one committed preview site release (immutable keys only). */
export async function readPreviewRelease(store: Pick<Store, 'get'>, siteRelease: string): Promise<PreviewRelease> {
  if (!SITE_RELEASE.test(siteRelease)) throw new ReleaseReadError(`${siteRelease} is not a site release ID`);
  const reader = createRawReader(store);
  const sr = trustRecord(
    'site-release',
    await readJson(reader.readSiteReleaseRecord('preview', siteRelease as `sr_${string}`)),
  );
  const cr = trustRecord(
    'content-release',
    await readJson(reader.readContentReleaseRecord('preview', sr.content_release)),
  );
  const value = await readJson(reader.readCodeReleaseRecord(sr.code_release));
  const invalid = (reason: string) => new ReleaseReadError(`Code release ${sr.code_release}: ${reason}`);
  const { record: cd } = verifiedCodeSettings(sr.code_release, value, invalid);
  return { siteRelease, sr, cr, cd };
}

export function reviewCodeFile(release: PreviewRelease, file: string): boolean {
  return publicCodeFile(file) && Object.hasOwn(release.cd.files, file);
}

/** A preview body by digest, checked against it (`preview/blobs/sha256/<hex>`). */
export async function readPreviewBody(store: Pick<Store, 'get'>, digest: Digest): Promise<Buffer> {
  const key = `${PREVIEW_PREFIX}blobs/sha256/${hexOf(digest)}`;
  const result = await createRawReader(store).readObjectRaw(key);
  if (result.status !== 'ok') throw new ReleaseReadError(`${key} is missing from the store`);
  if (digestBytes(result.body) !== digest) throw new ReleaseReadError(`${key} failed its digest check`);
  return result.body;
}

export async function readShell(store: Pick<Store, 'get'>, release: PreviewRelease): Promise<ShellRecord> {
  return (await readJson(
    createRawReader(store).readRecord(`code/${release.sr.code_release}/${release.cd.shell}`),
  )) as ShellRecord;
}

/**
 * The shell of the release and the chrome of one of its pages (release-formats site-chrome.ts): the
 * fragment bodies come from this same preview release, so a review shows the header it will publish with.
 */
export async function readReviewFrame(
  store: Pick<Store, 'get'>,
  release: PreviewRelease,
  entry: ContentEntry,
): Promise<{ shell: ShellRecord; chrome: ChromeHtml | null }> {
  const shell = await readShell(store, release);
  if (!shell.chrome) return { shell, chrome: null };
  const { entries } = release.cr;
  const find = (path: string): ContentEntry | null => (Object.hasOwn(entries, path) ? (entries[path] ?? null) : null);
  const paths = pageChromePaths(shell.chrome, entry.metadata.fields);
  const read = async (fragment: ContentEntry) => (await readPreviewBody(store, fragment.body)).toString('utf8');
  return { shell, chrome: await readPageChrome(paths, find, read) };
}

/** The code release's component descriptor as stored (unchecked), or null when it names none. */
export async function readDescriptor(store: Pick<Store, 'get'>, release: PreviewRelease): Promise<unknown> {
  if (!release.cd.component_assets) return null;
  return readJson(createRawReader(store).readRecord(`code/${release.sr.code_release}/${release.cd.component_assets}`));
}

/** The code release's template registry as stored (unchecked), or null when its record lists none. */
export async function readTemplates(store: Pick<Store, 'get'>, release: PreviewRelease): Promise<unknown> {
  if (!Object.hasOwn(release.cd.files, TEMPLATES_FILE)) return null;
  return readJson(createRawReader(store).readRecord(`code/${release.sr.code_release}/${TEMPLATES_FILE}`));
}

/** The page entry of `pageId` in the release, or null. */
export function pageOf(release: PreviewRelease, pageId: string): PlacedEntry | null {
  return findEntry(release.cr, pageId);
}

/** The entry a review target pinned: the one at `path`, when it is the page's; none where no page was pinned. */
export function pinnedEntry(release: PreviewRelease, path: string, pageId: string | undefined): ContentEntry | null {
  if (pageId === undefined) return null;
  const { entries } = release.cr;
  const entry = Object.hasOwn(entries, path) ? entries[path] : undefined;
  return entry !== undefined && entry.page_id === pageId ? entry : null;
}

export interface ChannelRelease {
  siteRelease: string;
  generation: number;
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
}

/** The release a channel's reference names now (null: no reference). For state reads and confirm pins only. */
export async function readChannel(
  store: Pick<Store, 'get'>,
  channel: 'live' | 'preview',
): Promise<ChannelRelease | null> {
  const reader = createRawReader(store);
  const ref = await reader.readRefRecord(channel);
  if (ref.status === 'missing') return null;
  // The ref's SyntaxError propagates unchanged (records translate it; the ref never did).
  if (ref.status === 'invalid-json') throw ref.error;
  const record = trustRecord('site-ref', ref.value);
  const sr = trustRecord('site-release', await readJson(reader.readSiteReleaseRecord(channel, record.site_release)));
  const cr = trustRecord(
    'content-release',
    await readJson(reader.readContentReleaseRecord(channel, sr.content_release)),
  );
  return { siteRelease: record.site_release, generation: record.generation, sr, cr };
}

/** Where a page is in a channel's release, as the state of a page tells it; null: the channel has no release. */
export function pageInChannel(channel: ChannelRelease | null, pageId: string | null) {
  if (channel === null) return null;
  const { siteRelease, generation, cr } = channel;
  const found = pageId === null ? null : findEntry(cr, pageId);
  const bodySha256 = found?.entry.body.slice('sha256:'.length) ?? null;
  return { siteRelease, generation, contains: found !== null, path: found?.path ?? null, bodySha256 };
}

/** A preview entry with its media keys as live keys (for comparing a preview page with live). */
export function asLiveEntry(entry: ContentEntry): ContentEntry {
  return {
    ...entry,
    media: entry.media.map((key) => (key.startsWith(PREVIEW_PREFIX) ? key.slice(PREVIEW_PREFIX.length) : key)),
  };
}

/**
 * The key a review target lists for the media file `name`: the shared `media/<name>` (contract §2), or the
 * `preview/media/<name>` copy that targets recorded before media keys were shared list; null when neither.
 */
export function reviewMediaKey(name: string, isListed: (key: string) => boolean): string | null {
  return [`media/${name}`, `preview/media/${name}`].find(isListed) ?? null;
}

// The bytes of one image a page uses. Its media handle carries the media item and file state the page
// was read with; the media and file entities are checked against it BEFORE and again AFTER the bytes are
// read, so a save during the download is caught (SOURCE_CHANGED, retryable): a page is never paired with
// other media. Files are read only from the Drupal site itself.
import type { MediaResult, OperationContext } from 'foliwake/plugin-api';

import { isUuid } from './convert-temporary.js';
import { maybeDocument, type JsonRecord } from './documents.js';
import { SourceFailure, discard, failureOf, get, isRecord } from './http.js';
import { epoch } from './members.js';
import type { Language } from './settings.js';
import { apiBase, languageOf, type Site } from './site.js';

/** A parsed media handle (imageOfFile in members.ts): language, media item and file state. */
type Handle = Record<string, any>;

const changed = (what: string): SourceFailure =>
  new SourceFailure(
    'SOURCE_CHANGED',
    `${what} changed after the page was read; the page is not paired with other media`,
    {
      retryable: true,
      fix: 'Sync again.',
    },
  );

/** The handle of the request when it is one of this plugin's, else null (read inside the parse, as before). */
function parseHandle(request: { handle: string }): Handle | null {
  let h: unknown;
  try {
    h = JSON.parse(request.handle);
  } catch {
    h = null;
  }
  if (!isRecord(h) || typeof h.f !== 'string' || !isUuid(h.f) || typeof h.l !== 'string') return null;
  if (h.m !== null && (typeof h.m !== 'string' || !isUuid(h.m))) return null;
  return h;
}

/** The media item must still be in the handle's state, pointing to the same file. */
async function verifyMedia(
  site: Site,
  op: OperationContext,
  lang: Language,
  handle: Handle,
  when: string,
): Promise<void> {
  const media = await maybeDocument(site, op, `${apiBase(site, lang)}/media/image/${handle.m}`, `media ${handle.m}`);
  if (media === null || !isRecord(media.data)) throw changed(`media item ${handle.m} (removed ${when})`);
  const a = media.data.attributes ?? {};
  const fileRef = media.data.relationships?.field_media_image?.data;
  const sameMedia = Number(a.drupal_internal__vid) === handle.mv && String(a.changed) === handle.mc;
  if (!sameMedia || !isRecord(fileRef) || fileRef.id !== handle.f) throw changed(`media item ${handle.m} (${when})`);
}

/** The media item (when there is one) and the file entity in the handle's state; returns the file's attributes. */
async function verify(
  site: Site,
  op: OperationContext,
  lang: Language,
  handle: Handle,
  when: string,
): Promise<JsonRecord> {
  if (typeof handle.m === 'string') await verifyMedia(site, op, lang, handle, when);
  const file = await maybeDocument(site, op, `${apiBase(site, lang)}/file/file/${handle.f}`, `file ${handle.f}`);
  if (file === null || !isRecord(file.data)) throw changed(`image file ${handle.f} (removed ${when})`);
  const attributes = file.data.attributes ?? {};
  const sameFile =
    String(attributes.changed) === handle.fc &&
    Number(attributes.filesize) === handle.fs &&
    String(attributes.filemime).toLowerCase() === handle.ft;
  if (!sameFile) throw changed(`image file ${handle.f} (${when})`);
  return attributes;
}

/** The download address of a file: on the Drupal site itself only. */
function downloadUrl(site: Site, handle: Handle, fa: JsonRecord): URL {
  const relative = isRecord(fa.uri) && typeof fa.uri.url === 'string' ? fa.uri.url : null;
  if (relative === null) {
    throw new SourceFailure('DRUPAL_MEDIA_UNSUPPORTED', `image file ${handle.f} has no download address`);
  }
  let url: URL;
  try {
    url = new URL(relative, site.origin);
  } catch {
    throw new SourceFailure('DRUPAL_MEDIA_UNSUPPORTED', `image file ${handle.f} has an invalid download address`);
  }
  if (url.origin !== site.origin) {
    const host = `${url.protocol}//${url.host}`;
    const message =
      `image file ${handle.f} is served from another host (${host}); ` +
      'only files on the Drupal site itself are read';
    throw new SourceFailure('DRUPAL_MEDIA_UNSUPPORTED', message);
  }
  return url;
}

/** The file's bytes; their size must be the one Drupal records. */
async function download(site: Site, op: OperationContext, handle: Handle, url: URL): Promise<Uint8Array> {
  const response = await get(op, url.href, { ...site.headers, accept: '*/*' }, `image file ${handle.f}`);
  if (response.status === 404) {
    discard(response);
    throw changed(`image file ${handle.f} (its bytes are gone)`);
  }
  if (response.status !== 200) {
    discard(response);
    throw failureOf(response, `image file ${handle.f}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== handle.fs) {
    throw changed(
      `image file ${handle.f} (its size is ${bytes.byteLength} bytes, Drupal records ${String(handle.fs)})`,
    );
  }
  return bytes;
}

/** The bytes of the image `mediaHandle` names, or a failure (thrown). */
export async function readMediaBytes(
  site: Site,
  op: OperationContext,
  request: { handle: string },
): Promise<MediaResult> {
  const h = parseHandle(request);
  if (h === null) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'unknown media handle');
  const lang = languageOf(site, h.l);
  if (!lang) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'unknown media handle');
  const fa = await verify(site, op, lang, h, 'before the download');
  const url = downloadUrl(site, h, fa);
  const bytes = await download(site, op, h, url);
  await verify(site, op, lang, h, 'during the download');
  const revision = `f${String(fa.drupal_internal__fid)}.${epoch(fa.changed)}.${bytes.byteLength}`;
  return { kind: 'ready', bytes, mediaType: h.ft as string, revision };
}

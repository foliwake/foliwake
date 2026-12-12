// JSON:API article resources → members: one published article node in one language, with its body,
// alias and lead image (field_media_image → image media → file, from the document's `included`). An
// item's revision covers the node revision and `changed`, its media entity and the media's file, so a
// media-only change changes the article's revision.
import { SourceFailure, isRecord } from './http.js';
import type { JsonRecord } from './documents.js';
import { isUuid } from './convert-temporary.js';
import type { Language } from './settings.js';

export type Image = {
  name: string;
  alt: string;
  handle: string;
  revision: string;
  fileUuid: string;
  altRaw: string | null;
};
export type ImageOrError = Image | { error: string };
export type Member = {
  uuid: string;
  nid: number;
  vid: number;
  langcode: string;
  title: string;
  rawTitle: string;
  created: string;
  changed: string;
  alias: string | null;
  body: { value: string; format: string | null } | null;
  revision: string;
  image: ImageOrError | null;
};
type MediaState = { uuid: string; vid: number; changed: string };
type Included = Map<string, JsonRecord>;

const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
};
const UNEXPECTED_ARTICLE = 'Drupal returned an article resource in an unexpected form';

/** Seconds since the epoch of a Drupal ISO date (the value itself when it does not parse). */
export const epoch = (value: unknown): string => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? String(value) : String(Math.floor(ms / 1000));
};

/** Text without control characters and with collapsed whitespace ('' for a non-string). */
function clean(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whether a lead image was read without an error. */
export const isImage = (image: ImageOrError | null): image is Image => image !== null && !('error' in image);

/** `${type}:${id}` → resource of a document's `included`. */
export function includedOf(doc: JsonRecord): Included {
  const out: Included = new Map();
  for (const r of Array.isArray(doc.included) ? doc.included : []) {
    if (isRecord(r) && typeof r.type === 'string' && typeof r.id === 'string') out.set(`${r.type}:${r.id}`, r);
  }
  return out;
}

/**
 * An image file: its page name, alt text, media handle (the state readMedia must find again) and revision.
 * `media`: the media item it belongs to (null for a file embed); `altRaw`: the media item's own stored
 * alt (null for a file embed: its alt is in the body).
 */
export function imageOfFile(
  file: JsonRecord,
  lang: Language,
  alt: string,
  media: MediaState | null,
  altRaw: string | null = null,
): ImageOrError {
  const a = file.attributes ?? {};
  const mime = typeof a.filemime === 'string' ? a.filemime.toLowerCase() : '';
  const ext = IMAGE_TYPES[mime];
  if (!ext) {
    const kind = mime || 'of an unknown type';
    const supported = 'only JPEG, PNG, GIF, WebP and AVIF images are supported';
    return { error: `the image file ${String(a.filename ?? file.id)} is ${kind}; ${supported}` };
  }
  const size = Number(a.filesize);
  if (!Number.isSafeInteger(size) || size < 0) return { error: `the image file ${String(file.id)} has no size` };
  const handle = JSON.stringify({
    l: lang.langcode,
    m: media ? media.uuid : null,
    mv: media ? media.vid : null,
    mc: media ? media.changed : null,
    f: String(file.id),
    fc: String(a.changed),
    fs: size,
    ft: mime,
  });
  const mediaRevision = media ? `m${media.vid}.${epoch(media.changed)}-` : '';
  const revision = `${mediaRevision}f${String(a.drupal_internal__fid)}.${epoch(a.changed)}.${size}`;
  return { name: `../media/${String(file.id)}.${ext}`, alt, handle, revision, fileUuid: String(file.id), altRaw };
}

/** The image of a media--image resource (its file from `included`). */
export function imageOfMedia(
  media: JsonRecord,
  included: Included,
  lang: Language,
  altOverride: string | null,
): ImageOrError {
  const fileRef = media.relationships?.field_media_image?.data;
  if (!isRecord(fileRef) || typeof fileRef.id !== 'string') {
    return { error: `the image media item ${media.id} has no image file` };
  }
  const file = included.get(`file--file:${fileRef.id}`);
  if (!file) return { error: `the image file of media item ${media.id} is not readable` };
  const a = media.attributes ?? {};
  const altRaw = typeof fileRef.meta?.alt === 'string' ? fileRef.meta.alt : null;
  const state = { uuid: String(media.id), vid: Number(a.drupal_internal__vid), changed: String(a.changed) };
  return imageOfFile(file, lang, altOverride ?? clean(fileRef.meta?.alt), state, altRaw);
}

/** The lead image of a node (field_media_image → media → file) from `included`. */
function leadImage(node: JsonRecord, included: Included, lang: Language): ImageOrError | null {
  const ref = node.relationships?.field_media_image?.data;
  if (ref === null || ref === undefined) return null;
  if (!isRecord(ref) || typeof ref.id !== 'string') return { error: 'the article image reference is malformed' };
  if (ref.type !== 'media--image') {
    return { error: `the article image is a ${String(ref.type)} item; only image media are supported` };
  }
  const media = included.get(`media--image:${ref.id}`);
  if (!media) {
    return { error: `the image media item ${ref.id} is not readable (unpublished, deleted or not accessible)` };
  }
  return imageOfMedia(media, included, lang, null);
}

/** The body field: its raw value and text format, or null without one. */
function bodyOf(a: JsonRecord): Member['body'] {
  if (!isRecord(a.field_body) || typeof a.field_body.value !== 'string') return null;
  return { value: a.field_body.value, format: typeof a.field_body.format === 'string' ? a.field_body.format : null };
}

/** The item revision: the node's, then its lead image's state. */
function memberRevision(vid: number, changed: unknown, image: ImageOrError | null): string {
  const imagePart = image === null ? 'noimage' : 'error' in image ? 'imageerror' : image.revision;
  return [`n${vid}.${epoch(changed)}`, imagePart].join('-');
}

const aliasOf = (a: JsonRecord): string | null =>
  isRecord(a.path) && typeof a.path.alias === 'string' && a.path.alias !== '' ? a.path.alias : null;

/** Whether `node` is a node--article resource with a UUID and attributes. */
const isArticleResource = (node: unknown): node is JsonRecord =>
  isRecord(node) &&
  node.type === 'node--article' &&
  typeof node.id === 'string' &&
  isUuid(node.id) &&
  isRecord(node.attributes);

/** One node resource as a member of a language (null: not a translation in it, or not published). */
export function memberOf(node: unknown, included: Included, lang: Language): Member | null {
  if (!isArticleResource(node)) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', UNEXPECTED_ARTICLE, { retryable: false });
  }
  const a = node.attributes;
  if (a.langcode !== lang.langcode) return null; // no translation: JSON:API fell back to another language
  if (a.status !== true) return null;
  const vid = Number(a.drupal_internal__vid);
  const nid = Number(a.drupal_internal__nid);
  const image = leadImage(node, included, lang);
  const body = bodyOf(a);
  const revision = memberRevision(vid, a.changed, image);
  return {
    uuid: node.id,
    nid,
    vid,
    langcode: lang.langcode,
    title: clean(a.title),
    rawTitle: typeof a.title === 'string' ? a.title : '',
    created: String(a.created),
    changed: String(a.changed),
    alias: aliasOf(a),
    body,
    revision,
    image,
  };
}

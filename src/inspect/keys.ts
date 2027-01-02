// What an inspection may name in storage. Every key is validated here before it becomes a node, a retention target
// or a store call; nothing else makes references.
//
// Two reference types:
// - TargetRef: a validated key with its class (`record`, `public-object`, `private-object`). It grants nothing: it is
//   what node identity and the retention scan match.
// - ProbeRef: permission to `head` a public object, a bound catalog original or a private redirect object.
//   A probe never gives permission to read. No bytes of a catalog original pass an inspection.
// Both are issued here and checked again at run time (an object of the same shape made elsewhere is refused).
import { IMAGE_EXTENSIONS } from '@foliwake/release-formats/constants';
import { DATA_FILE_FORMATS } from '@foliwake/release-formats/data-files';
import { DOWNLOAD_ONLY_EXTENSION } from '@foliwake/release-formats/download-only';

import { BINDING_DOMAINS, type BindingDomain } from '../bindings/records.js';
import { REFERENCE_IMAGE_EXTENSIONS } from '../content/reference-images.js';
import { imageKind } from '../files/image.js';
import { type KeyClass, isPrivateKey, storedKeyOf } from '../files/key-class.js';
import { extensionsOf } from '../files/kinds.js';
import type { Channel } from '../publish/records.js';
import type { Digest } from '../shared/canonical.js';

export type TargetClass = 'record' | 'public-object' | 'private-object';

/** The public objects an entry names. */
export type PublicObjectKind = 'body' | 'markdown' | 'media';

export interface TargetRef {
  readonly class: TargetClass;
  readonly key: string;
  /** For a public object: what it is. */
  readonly kind: PublicObjectKind | null;
}

export interface ProbeRef {
  readonly key: string;
}

/** The binding domains whose uses records an inspection reads. */
export const INSPECTED_DOMAINS = BINDING_DOMAINS;
export type InspectedDomain = BindingDomain;

/** Longer than any key a grammar below allows. */
const MAX_KEY_LENGTH = 200;

const HEX64 = '[0-9a-f]{64}';
const SITE_RELEASE = 'sr_[0-9a-f]{32}';
const DOMAINS = INSPECTED_DOMAINS.join('|');

const REDIRECT = new RegExp(`^(preview/)?redirects/sha256/${HEX64}$`);

export function redirectTarget(key: string): TargetRef {
  if (!REDIRECT.test(key)) throw new TypeError('Invalid redirect key');
  return target('private-object', key, null);
}

/** Every record key an inspection may read. */
const RECORD_GRAMMARS: readonly RegExp[] = Object.freeze([
  REDIRECT,
  /^site\.json$/,
  /^refs\/(live|preview)\.json$/,
  new RegExp(`^(preview/)?site-releases/${SITE_RELEASE}\\.json$`),
  new RegExp(`^(preview/)?content-releases/cr_${HEX64}\\.json$`),
  new RegExp(`^bindings/v1/(${DOMAINS})/uses/${HEX64}\\.json$`),
  new RegExp(`^bindings/v1/evidence/${SITE_RELEASE}\\.json$`),
  // The public part of a collection (releases-delivery.md §3.10): a version, its files and the history.
  new RegExp(`^lookups/(versions/${HEX64}\\.json|(files|history)/sha256/${HEX64})$`),
]);

/**
 * Every extension a stored media object of an entry may have: the union of the raster copy extensions (the image
 * extensions, the keys of the media converter's format table by its type), the reference-image extensions (with
 * SVG), the data-file extensions (data files and their companions) and that of files that are only downloaded.
 * Derived, never typed by hand.
 */
export const PUBLIC_MEDIA_EXTENSIONS: readonly string[] = Object.freeze(
  [
    ...new Set([
      ...IMAGE_EXTENSIONS,
      ...REFERENCE_IMAGE_EXTENSIONS,
      ...Object.keys(DATA_FILE_FORMATS),
      DOWNLOAD_ONLY_EXTENSION,
    ]),
  ].sort(),
);

const issuedTargets = new WeakSet<TargetRef>();
const issuedProbes = new WeakSet<ProbeRef>();

function target(cls: TargetClass, key: string, kind: PublicObjectKind | null): TargetRef {
  const ref: TargetRef = Object.freeze({ class: cls, key, kind });
  issuedTargets.add(ref);
  return ref;
}

const isPlainKey = (key: unknown): key is string =>
  typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH;

const CATALOG_KEY = /^catalog\/v1\/(epoch|genesis|journal\/ep_[0-9a-z]{20}\/\d{12})\.json$/;

/** Whether `key` is one of the media catalog's journal: read by the catalog itself, through the boundary. */
export const isCatalogKey = (key: unknown): key is string => isPlainKey(key) && CATALOG_KEY.test(key);

/** Whether `key` is a record key an inspection may read. */
export function isRecordKey(key: unknown): key is string {
  return isPlainKey(key) && RECORD_GRAMMARS.some((grammar) => grammar.test(key));
}

/** The target of a record key; null when no record grammar allows it. */
export function recordTarget(key: unknown): TargetRef | null {
  return isRecordKey(key) ? target('record', key, null) : null;
}

/** The namespace of a public object, checked before its name and extension. */
function publicKind(key: string, channel: Channel): { kind: PublicObjectKind; rest: string } | null {
  const prefix = channel === 'preview' ? 'preview/' : '';
  if (key.startsWith(`${prefix}blobs/sha256/`))
    return { kind: 'body', rest: key.slice(`${prefix}blobs/sha256/`.length) };
  if (channel === 'preview' && key.startsWith('preview/markdown/sha256/')) {
    return { kind: 'markdown', rest: key.slice('preview/markdown/sha256/'.length) };
  }
  if (key.startsWith('media/')) return { kind: 'media', rest: key.slice('media/'.length) };
  if (channel === 'preview' && key.startsWith('preview/media/')) {
    return { kind: 'media', rest: key.slice('preview/media/'.length) };
  }
  return null;
}

const HEX_NAME = new RegExp(`^${HEX64}$`);

/** A media name: 64 hex, then one extension of PUBLIC_MEDIA_EXTENSIONS. */
function isMediaName(rest: string): boolean {
  const name = rest.slice(0, 64);
  const extension = rest.slice(64);
  return HEX_NAME.test(name) && PUBLIC_MEDIA_EXTENSIONS.includes(extension);
}

/**
 * The target of a public object a `channel` entry names; null for anything else: another namespace (`private/`,
 * another channel's prefix), traversal segments, an empty or oversized key, a name that is not 64 hex, or an
 * extension the store never publishes. The caller reports null as RECORD_INVALID on the entry that listed it.
 */
export function parsePublicObject(key: unknown, channel: Channel): TargetRef | null {
  if (!isPlainKey(key)) return null;
  const parsed = publicKind(key, channel);
  if (parsed === null) return null;
  const valid = parsed.kind === 'media' ? isMediaName(parsed.rest) : HEX_NAME.test(parsed.rest);
  return valid ? target('public-object', key, parsed.kind) : null;
}

/** The target of a domain's uses record; null for a domain an inspection does not read, or a bad digest. */
export function usesTarget(domain: string, digest: unknown): TargetRef | null {
  if (!(INSPECTED_DOMAINS as readonly string[]).includes(domain) || typeof digest !== 'string') return null;
  if (!digest.startsWith('sha256:')) return null;
  return recordTarget(`bindings/v1/${domain}/uses/${digest.slice('sha256:'.length)}.json`);
}

/** Whose uses record a target is: its domain and digest; null for any other record. */
export function usesRecordOf({ key }: TargetRef): { domain: InspectedDomain; digest: Digest } | null {
  const domain = INSPECTED_DOMAINS.find((each) => key.startsWith(`bindings/v1/${each}/uses/`));
  if (domain === undefined) return null;
  return { domain, digest: `sha256:${key.slice(-'.json'.length - 64, -'.json'.length)}` };
}

const ORIGINAL_EXTENSIONS: readonly string[] = extensionsOf(imageKind);

/** Whether `key` is that of an original: 64 hex and the extension of an image. */
function isOriginalKey(key: string): boolean {
  const name = key.slice(storedKeyOf('private', '', '').length);
  return isPrivateKey(key) && HEX_NAME.test(name.slice(0, 64)) && ORIGINAL_EXTENSIONS.includes(name.slice(64));
}

/** The target of the file behind a bound catalog version, by its key class; null for what no grammar allows. */
export function originalTarget(keyClass: KeyClass, name: string, channel: Channel): TargetRef | null {
  const key = storedKeyOf(keyClass, name, '');
  if (keyClass === 'media') return parsePublicObject(key, channel);
  return isPlainKey(key) && isOriginalKey(key) ? target('private-object', key, null) : null;
}

/** Whether an inspection may ask for the headers of `key`. */
export const isProbeKey = (key: string): boolean =>
  REDIRECT.test(key) ||
  isOriginalKey(key) ||
  (parsePublicObject(key, 'preview') ?? parsePublicObject(key, 'live')) !== null;

/** Whether `ref` was issued here (not merely shaped like a target). */
export function isTargetRef(ref: unknown): ref is TargetRef {
  return typeof ref === 'object' && ref !== null && issuedTargets.has(ref as TargetRef);
}

/** Permission to `head` a stored object. Throws for a record or a ref not issued here. */
export function probeOf(ref: TargetRef): ProbeRef {
  if (!isTargetRef(ref) || ref.class === 'record') {
    throw new TypeError('only an issued target of a stored object can be probed');
  }
  const probe: ProbeRef = Object.freeze({ key: ref.key });
  issuedProbes.add(probe);
  return probe;
}

/** Whether `probe` was issued by probeOf. */
export function isProbeRef(probe: unknown): probe is ProbeRef {
  return typeof probe === 'object' && probe !== null && issuedProbes.has(probe as ProbeRef);
}

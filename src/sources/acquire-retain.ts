// Retain step of a source sync's read phase (moved from acquire-read.ts): the baseline's document and
// contributed media of every kept item go into the new snapshot, verified against the base manifest.
//
// F2 (copy-on-write snapshots, objects.ts): a kept file is a hard link of the base file, not a copy. A base
// file that IS its object (same inode as objects/sha256/<digest>) was hashed when it was stored, so it is
// trusted without hashing again; any other base file (older snapshots, another file system) is read and
// hashed as before. A document is still read: its text is checked for credentials and image references.
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { type Digest, digestBytes } from '../shared/canonical.js';
import { count, startPhase } from '../observability/timings.js';
import type { ReadReason } from './scoped.js';
import { recordCoversImages } from './scoped.js';
import { imageReferences } from './plugin-helpers.js';
import { cachedValue } from '../content/page-cache.js';
import { JobFailure } from './job-errors.js';
import { linkOrCopy, objectPath } from './objects.js';
import type { Reader } from './acquire-read.js';

type Unretain = (ids: readonly string[], why: ReadReason) => Promise<void>;
type Base = NonNullable<Reader['facts']['scope']['plan']>['baseline'];

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Verified {
  from: string;
  size: number;
  /** The bytes (documents only). */
  bytes: Uint8Array | null;
}
/** Base files checked up front, at most BATCH at once (null: missing or not its manifest digest). */
type Checked = Map<string, Verified | null>;
const BATCH = 32;

/** The base file of `relative` when it matches its manifest digest (null: missing or changed). */
async function verifiedBase(base: Base, relative: string, wantBytes: boolean): Promise<Verified | null> {
  const from = path.join(base.filesDir, ...relative.split('/'));
  const digest = base.manifest.files[relative];
  if (digest === undefined) return null;
  const object = objectPath(base.stateDir, digest);
  const [own, stored] = await Promise.all([stat(from).catch(() => null), object ? stat(object).catch(() => null) : null]);
  if (own === null) return null;
  const trusted = stored !== null && stored.ino === own.ino && stored.dev === own.dev;
  if (trusted && !wantBytes) return { from, size: own.size, bytes: null };
  const bytes = await readFile(from).catch(() => null);
  if (bytes === null || (!trusted && digestBytes(bytes) !== digest)) return null;
  return { from, size: own.size, bytes };
}

/** Every document and media file the kept items need from the base, checked in parallel. */
async function checkBase(reader: Reader, base: Base, ids: readonly string[]): Promise<Checked> {
  const record = reader.facts.scope.plan!.record;
  const wanted = new Map<string, boolean>();
  for (const id of ids) {
    wanted.set(reader.facts.baseByNative.get(id)!.document, true);
    for (const file of record.items[id]!.media) if (!wanted.has(file)) wanted.set(file, false);
  }
  const entries = [...wanted];
  const checked: Checked = new Map();
  for (let i = 0; i < entries.length; i += BATCH) {
    const batch = entries.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(([file, bytes]) => verifiedBase(base, file, bytes)));
    batch.forEach(([file], index) => checked.set(file, results[index] ?? null));
  }
  return checked;
}

/** The image paths each kept document references (document → paths). */
type Images = Map<string, string[]>;

/**
 * The image paths of every kept document that was verified, by its manifest digest: parsing ~200 documents
 * was most of a retain, so the paths of a document's bytes are kept in the page cache (page-cache.ts).
 */
async function documentImages(reader: Reader, base: Base, checked: Checked, ids: readonly string[]): Promise<Images> {
  const { baseByNative, authoringDefault } = reader.facts;
  const images: Images = new Map();
  for (const id of ids) {
    const { document } = baseByNative.get(id)!;
    const doc = checked.get(document);
    const digest = base.manifest.files[document];
    if (!doc?.bytes || digest === undefined || images.has(document)) continue;
    const bytes = doc.bytes;
    const parse = () => imageReferences(bytes, document, { authoringDefault }).map((ref) => ref.path);
    images.set(document, await cachedValue(base.stateDir, ['image-references', document, authoringDefault, digest], parse));
  }
  return images;
}

/** Records a verified base file for the new snapshot (false: the name holds other bytes now); linked later. */
function keep(reader: Reader, links: Array<[string, string]>, relative: string, verified: Verified, digest: Digest): boolean {
  const { filesDir, written } = reader.files;
  const known = written.get(relative);
  if (known !== undefined) return known === digest;
  reader.totalBytes += verified.size;
  if (reader.totalBytes > reader.facts.maxSnapshotBytes)
    throw new JobFailure('SOURCE_LIMIT_EXCEEDED', `the snapshot exceeds ${reader.facts.maxSnapshotBytes} bytes`);
  links.push([verified.from, path.join(filesDir, ...relative.split('/'))]);
  written.set(relative, digest);
  return true;
}

/** The recorded links made, BATCH at once (copies where links are impossible). */
async function placeLinks(links: ReadonlyArray<[string, string]>): Promise<void> {
  for (const dir of new Set(links.map(([, to]) => path.dirname(to)))) await mkdir(dir, { recursive: true });
  for (let i = 0; i < links.length; i += BATCH) {
    const kinds = await Promise.all(links.slice(i, i + BATCH).map(([from, to]) => linkOrCopy(from, to)));
    for (const kind of kinds) count(kind === 'link' ? 'snapshot.linked' : 'snapshot.copied');
  }
}

/**
 * The revision a kept item is recorded at. A confirmed one is, by its fingerprint, the same at the revision listed
 * now (the pinned commit), as a full read would record it; any other stays at the revision it was read at.
 */
function keptRevision(reader: Reader, id: string): string | null {
  const { baseByNative, byNative, confirmed } = reader.facts;
  const kept = confirmed.has(id) ? byNative.get(id) : undefined;
  return (kept ?? baseByNative.get(id)!).revision;
}

/** The document of one kept item into the snapshot; the reason it cannot be kept, or null. */
function keepDocument(reader: Reader, base: Base, checked: Checked, links: Array<[string, string]>, id: string, images: Images): string | null {
  const { baseByNative } = reader.facts;
  const before = baseByNative.get(id)!;
  const doc = checked.get(before.document) ?? null;
  if (doc === null || doc.bytes === null) return `document ${before.document} of the selected snapshot is missing or does not match its manifest digest`;
  if (reader.job.secrets.leaks(Buffer.from(doc.bytes).toString('utf8'))) return `document ${before.document} of the selected snapshot contains a credential value`;
  const entry = reader.facts.scope.plan!.record.items[id]!;
  const uncovered = recordCoversImages(entry, before.document, images.get(before.document) ?? []);
  if (uncovered) return uncovered;
  const { documents } = reader.files;
  if (documents.has(before.document)) return `document ${before.document} is used by another item now`;
  if (!keep(reader, links, before.document, doc, base.manifest.files[before.document]!)) return `document ${before.document} conflicts with a file read now`;
  const kept = { bytes: doc.bytes, locations: before.locations, observed: before.observed };
  documents.set(before.document, { nativeId: id, pageId: before.page_id, revision: keptRevision(reader, id), ...kept });
  return null;
}

/** The media one kept item contributed; the reason it cannot be kept, or null. */
function keepMedia(reader: Reader, base: Base, checked: Checked, links: Array<[string, string]>, id: string): string | null {
  const plan = reader.facts.scope.plan!;
  const { written, sharedChanged, mediaFingerprints, media, itemMedia } = reader.files;
  const entry = plan.record.items[id]!;
  for (const file of entry.media) {
    const known = written.get(file);
    if (known !== undefined) {
      if (known !== base.manifest.files[file]) sharedChanged.add(file);
      continue;
    }
    const verified = checked.get(file) ?? null;
    if (verified === null) return `file ${file} of the selected snapshot is missing or does not match its manifest digest`;
    keep(reader, links, file, verified, base.manifest.files[file]!);
    const fingerprint = plan.record.fingerprints?.media[file];
    if (fingerprint !== undefined) mediaFingerprints.set(file, fingerprint);
    reader.retainedFiles.add(file);
    media.retained += 1;
  }
  itemMedia.set(id, new Set(entry.media));
  return null;
}

// ---- retain: the baseline's document and contributed media of every other listed item, verified
export async function retainBase(reader: Reader, unretain: Unretain): Promise<void> {
  const { retained, scope } = reader.facts;
  const plan = scope.plan;
  if (!plan || retained.size === 0) return;
  const base = plan.baseline;
  const endRetain = startPhase('scope.retain');
  const ids = [...retained].sort(compare);
  const checked = await checkBase(reader, base, ids);
  const images = await documentImages(reader, base, checked, ids);
  const links: Array<[string, string]> = [];
  let corrupt: string | null = null;
  for (const id of ids) {
    corrupt = keepDocument(reader, base, checked, links, id, images) ?? keepMedia(reader, base, checked, links, id);
    if (corrupt) break;
  }
  await placeLinks(links); // also before a fallback: every name `written` holds exists on disk
  endRetain();
  if (corrupt) {
    scope.fallBack('SCOPED_BASELINE_CORRUPT', `${corrupt}; every item is read`);
    await unretain([...retained], 'fallback');
  }
  count('pages.retained', retained.size);
}

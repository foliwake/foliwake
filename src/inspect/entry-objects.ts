// What one content entry names in storage, validated: its body, its preview Markdown, its listed media with the role
// the records give each key, and its uses records. The one reading of an entry, shared by the graph sources and the
// retention scan, so a node and the reason it is kept can never disagree.
//
// Roles come from the records only. A listed key that `metadata.files` describes is a data file or a companion; an
// SVG is a reference image (image copies are never SVG); any other listed image is an image copy. The records do not
// say which copies were made from one source image, nor tell a raster reference image from a copy.
import { bindingsOf } from '../bindings/records.js';
import { type Channel, type ContentEntry, channelPrefix } from '../publish/records.js';
import { type ReleaseDataFile, entryDataFiles } from '../publish/release-data-files.js';
import { INSPECTED_DOMAINS, type TargetRef, parsePublicObject, usesTarget } from './keys.js';
import type { ObjectRole } from './graph-model.js';

/** One object an entry names. `target` null: the key passes no grammar (RECORD_INVALID on the entry). */
export interface EntryObject {
  role: ObjectRole;
  target: TargetRef | null;
  /** The source name of a data file or companion. */
  name: string | null;
  /** For a companion: the key of the data file it was prepared for. */
  companionOf: string | null;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const hexOf = (digest: unknown): string =>
  typeof digest === 'string' && DIGEST.test(digest) ? digest.slice('sha256:'.length) : '';

/** Whether a value of a content release's `entries` has the shape of an entry. */
export function isContentEntry(value: unknown): value is ContentEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<ContentEntry>;
  const metadata = entry.metadata as unknown;
  return (
    typeof entry.page_id === 'string' &&
    typeof entry.body === 'string' &&
    Array.isArray(entry.media) &&
    typeof metadata === 'object' &&
    metadata !== null
  );
}

/** The file facts of an entry by `<sha256>.<ext>`; null: `metadata.files` cannot be read. */
export function fileFacts(entry: ContentEntry): Map<string, ReleaseDataFile[]> | null {
  const facts = new Map<string, ReleaseDataFile[]>();
  try {
    for (const file of entryDataFiles(entry)) {
      const name = `${file.sha256}.${file.ext}`;
      facts.set(name, [...(facts.get(name) ?? []), file]);
    }
    return facts;
  } catch {
    return null;
  }
}

const mediaName = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

function imageRole(key: string): ObjectRole {
  return key.endsWith('.svg') ? 'reference-image' : 'image-copy';
}

function* mediaObjects(entry: ContentEntry, channel: Channel): Iterable<EntryObject> {
  const facts = fileFacts(entry) ?? new Map<string, ReleaseDataFile[]>();
  const keyOfName = new Map<string, string>();
  for (const key of entry.media) if (typeof key === 'string') keyOfName.set(mediaName(key), key);
  const keyOfFile = new Map<string, string | undefined>();
  for (const [name, files] of facts) for (const file of files) keyOfFile.set(file.name, keyOfName.get(name));
  for (const key of entry.media) {
    const target = parsePublicObject(key, channel);
    const media = target?.kind === 'media' ? target : null;
    const files = media === null ? undefined : facts.get(mediaName(media.key));
    if (files === undefined) {
      yield { role: imageRole(String(key)), target: media, name: null, companionOf: null };
      continue;
    }
    for (const file of files) {
      const role = file.companionOf === null ? 'data-file' : 'companion';
      const companionOf = file.companionOf === null ? null : (keyOfFile.get(file.companionOf) ?? null);
      yield { role, target: media, name: file.name, companionOf };
    }
  }
}

function* usesObjects(entry: ContentEntry): Iterable<EntryObject> {
  const bindings = bindingsOf(entry.metadata);
  for (const domain of INSPECTED_DOMAINS) {
    const binding = bindings[domain];
    if (binding === undefined) continue;
    yield { role: 'uses', target: usesTarget(domain, binding?.uses), name: null, companionOf: null };
  }
}

/** Every public object an entry names, one at a time. */
export function* publicObjects(entry: ContentEntry, channel: Channel): Iterable<EntryObject> {
  const prefix = channelPrefix(channel);
  const plain = { name: null, companionOf: null };
  const body = parsePublicObject(`${prefix}blobs/sha256/${hexOf(entry.body)}`, channel);
  yield { ...plain, role: 'body', target: body };
  if (entry.markdown !== undefined) {
    const markdown = parsePublicObject(`${prefix}markdown/sha256/${hexOf(entry.markdown)}`, channel);
    yield { ...plain, role: 'markdown', target: markdown };
  }
  yield* mediaObjects(entry, channel);
}

/** The uses records an entry's bindings name, for the domains an inspection reads. */
export const boundRecords = (entry: ContentEntry): Iterable<EntryObject> => usesObjects(entry);

// The «before» of `foliwake drive check`: a Google Docs document saved as the Docs API returned it (--save), read
// back for --diff-against, and a Docs JSON from elsewhere (--input). Each image's contentUri is a temporary Google
// access URL (about 30 minutes): a saved snapshot keeps a placeholder instead, so the file holds no access URL;
// the converter still sees the image as usable (its images are checked with stand-in bytes, never downloaded).
import { readFile, writeFile } from 'node:fs/promises';

type Json = Record<string, any>;

export const SNAPSHOT_FORMAT = 'foliwake-drive-check/1';
const URI_PLACEHOLDER = 'removed-by-foliwake-drive-check';

export interface Snapshot {
  format: typeof SNAPSHOT_FORMAT;
  savedAt: string;
  documentId: string;
  revisionId: string | null;
  document: Json;
}

/** Writes the document as a snapshot (its image URLs replaced); returns what was written. */
export async function saveSnapshot(
  file: string,
  document: Json,
  now: () => Date = () => new Date(),
): Promise<Snapshot> {
  const snapshot: Snapshot = {
    format: SNAPSHOT_FORMAT,
    savedAt: now().toISOString(),
    documentId: String(document.documentId ?? ''),
    revisionId: typeof document.revisionId === 'string' ? document.revisionId : null,
    document: withoutImageUrls(document),
  };
  await writeFile(file, `${JSON.stringify(snapshot, null, 2)}\n`);
  return snapshot;
}

/** The document of a snapshot file, or of a file that holds a documents.get answer itself. */
export async function loadDocument(file: string): Promise<Json> {
  const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
  const json = (raw ?? {}) as Json;
  const document = json.format === SNAPSHOT_FORMAT ? json.document : json;
  if (!isDocument(document)) {
    throw new Error(`${file}: not a Google Docs document (documents.get JSON) nor a drive check snapshot`);
  }
  return document;
}

const isDocument = (value: unknown): value is Json =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Json).documentId === 'string' &&
  (Array.isArray((value as Json).tabs) || typeof (value as Json).body === 'object');

/**
 * A copy of the document with every `contentUri` replaced by a placeholder, wherever it is (inline and positioned
 * objects, every tab and child tab).
 */
export function withoutImageUrls(document: Json): Json {
  const copy = structuredClone(document);
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === 'object' && value !== null) {
      const object = value as Json;
      for (const [key, inner] of Object.entries(object)) {
        if (key === 'contentUri' && typeof inner === 'string' && inner !== '') object[key] = URI_PLACEHOLDER;
        else walk(inner);
      }
    }
  };
  walk(copy);
  return copy;
}

/** Whether the document's image URLs were removed (a snapshot): its images cannot be downloaded. */
export const hasRemovedImageUrls = (document: Json): boolean => JSON.stringify(document).includes(URI_PLACEHOLDER);

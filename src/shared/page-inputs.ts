// Digest of everything a page is generated from: its Markdown bytes and the
// bytes of every local image it references. Publication stores it as the
// entry's `source_digest`; `page changes` recomputes it from the working directory,
// so an image-only edit is detected as a change. A page whose source path mapping gave it values
// (src/content/page-mapping.ts) also hashes them: a rule change that changes them is a change too.
// A page that links data files (src/content/page-data-inputs.ts) hashes them, their companion
// records and companion files under `data`; other pages keep their digests byte for byte.
import { type Digest, digestBytes, digestRecord } from './canonical.js';

/** One file a page is generated from: its content-root-relative (or source-relative) path and bytes. */
export interface PageInputFile {
  path: string;
  bytes: Uint8Array;
}

// images: [{ path: content-root-relative path, bytes }]; order and duplicates do not matter.
export interface PageInputs {
  markdownBytes: Uint8Array;
  images?: ReadonlyArray<PageInputFile>;
  /** PageResult `mapped`: absent (pages without a mapping keep their digests). */
  mapped?: object | undefined;
  /** The data inputs of a page that links data files; absent or empty: none (the digest is as before). */
  data?: ReadonlyArray<PageInputFile>;
}

function fileDigests(files: ReadonlyArray<PageInputFile>): Record<string, Digest> {
  const digests: Record<string, Digest> = {};
  for (const { path, bytes } of files) digests[path] = digestBytes(bytes);
  return digests;
}

export function pageInputDigest({ markdownBytes, images = [], mapped, data = [] }: PageInputs): Digest {
  return digestRecord({
    schema: 'page-inputs/1',
    markdown: digestBytes(markdownBytes),
    images: fileDigests(images),
    ...(mapped ? { mapped } : {}),
    ...(data.length > 0 ? { data: fileDigests(data) } : {}),
  });
}

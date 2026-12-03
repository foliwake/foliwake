// Digest of everything a page is generated from: its Markdown bytes and the
// bytes of every local image it references. Publication stores it as the
// entry's `source_digest`; `page changes` recomputes it from the working directory,
// so an image-only edit is detected as a change. A page whose source path mapping gave it values
// (src/content/page-mapping.ts) also hashes them: a rule change that changes them is a change too.
import { type Digest, digestBytes, digestRecord } from './canonical.js';

// images: [{ path: content-root-relative path, bytes }]; order and duplicates do not matter.
export interface PageInputs {
  markdownBytes: Uint8Array;
  images?: ReadonlyArray<{ path: string; bytes: Uint8Array }>;
  /** PageResult `mapped`: absent (pages without a mapping keep their digests). */
  mapped?: object | undefined;
}

export function pageInputDigest({ markdownBytes, images = [], mapped }: PageInputs): Digest {
  const imageDigests: Record<string, Digest> = {};
  for (const { path, bytes } of images) imageDigests[path] = digestBytes(bytes);
  return digestRecord({ schema: 'page-inputs/1', markdown: digestBytes(markdownBytes), images: imageDigests, ...(mapped ? { mapped } : {}) });
}

// The `image` kind: a policy entry only. Images keep their own pipeline (src/media): it decodes every source image,
// which is the check of its bytes, re-encodes it into variants (`entry.media`) and never delivers the original. The
// entry records the formats and the default size limit (the pipeline's own, src/media/index.ts DEFAULT_LIMITS); a
// site with `files` may set `files.limits.image.maxBytes` up to the installation's ceiling, which the pipeline then
// holds source images to. No data file lookup returns the entry.
import type { FileCheck, FileFormat, FileKind } from './kinds.js';
import { IMAGE_MAX_BYTES } from './limits.js';

// The registry never checks an image: the image pipeline decodes it.
const decodedByPipeline = (): FileCheck => ({ ok: true });

const imageFormat = (ext: string, contentType: string, aliases?: string[]): FileFormat =>
  Object.freeze({ ext, contentType, validate: 'none', check: decodedByPipeline, ...(aliases ? { aliases } : {}) });

export const imageKind: FileKind = {
  id: 'image',
  formats: [
    imageFormat('.jpg', 'image/jpeg', ['.jpeg']),
    imageFormat('.png', 'image/png'),
    imageFormat('.webp', 'image/webp'),
    imageFormat('.gif', 'image/gif'),
    imageFormat('.avif', 'image/avif'),
  ],
  maxBytes: IMAGE_MAX_BYTES,
  ceilingBytes: IMAGE_MAX_BYTES,
  availability: 'always',
  // The variants keep the image route's headers (packages/origin/src/assets.ts); this is the kind's policy.
  delivery: Object.freeze({ range: false, rangesOnlyAbove: null, disposition: 'inline', sandbox: false }),
  variants: 'image',
  noun: 'an image',
  tooLargeFix: 'Export the image at a smaller size.',
};

// The `image` kind. Pages keep the image pipeline (src/media): it decodes every source image of the content,
// re-encodes it into variants (`entry.media`) and never delivers the original; no data file lookup returns this entry.
// An image uploaded as an original is of the `private` key class (key-class.ts): stored at `private/<sha256>.<ext>`,
// never delivered. Its check is real: the signature of its type first (image-signature.ts), then the whole image
// decoded on a check thread, within the pipeline's pixel budget (image-decode.ts), which also finds its facts. An SVG
// has no pixels: its text is read instead (svg/), and pages show the file itself. The
// default size limit is the pipeline's own (src/media/index.ts DEFAULT_LIMITS); a site with `files` may set
// `files.limits.image.maxBytes` up to the installation's ceiling, which the pipeline then holds source images to.
import type { ByteSource } from './byte-source.js';
import { IMAGE_HEAD_BYTES, signatureCheck } from './image-signature.js';
import type { FileCheck, FileFormat, FileKind } from './kinds.js';
import { IMAGE_MAX_BYTES } from './limits.js';
import { svgFormat } from './svg/format.js';

// Only the check thread decodes; looking the kind up loads no decoder.
async function decodeWhole(ext: string, source: ByteSource, label: string): Promise<FileCheck> {
  const { decodeImage } = await import('./image-decode.js');
  return decodeImage(ext, source, label);
}

function imageFormat(ext: string, contentType: string, aliases?: string[]): FileFormat {
  return Object.freeze({
    ext,
    contentType,
    validate: 'stream',
    headBytes: IMAGE_HEAD_BYTES,
    check: signatureCheck(ext),
    checkWhole: (source: ByteSource, label: string) => decodeWhole(ext, source, label),
    ...(aliases ? { aliases } : {}),
  });
}

export const imageKind: FileKind = {
  id: 'image',
  formats: [
    imageFormat('.jpg', 'image/jpeg', ['.jpeg']),
    imageFormat('.png', 'image/png'),
    imageFormat('.webp', 'image/webp'),
    imageFormat('.gif', 'image/gif'),
    imageFormat('.avif', 'image/avif'),
    svgFormat,
  ],
  maxBytes: IMAGE_MAX_BYTES,
  ceilingBytes: IMAGE_MAX_BYTES,
  availability: 'always',
  keyClass: 'private',
  // The variants keep the image route's headers (packages/origin/src/assets.ts); this is the kind's policy.
  delivery: Object.freeze({ range: false, rangesOnlyAbove: null, disposition: 'inline', sandbox: false }),
  variants: 'image',
  noun: 'an image',
  tooLargeFix: 'Export the image at a smaller size.',
};

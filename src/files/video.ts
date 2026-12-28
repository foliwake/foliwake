// The `video` kind: an MP4 file, 100 MB by default, served as `video/mp4` with byte ranges and never held whole. A site
// names it in `files.allow`, also for its media catalog: the first video there is a record that an older engine cannot
// read (docs/contracts/media-catalog.md §3), so nothing takes one before the site says so.
//
// The first bytes refuse a file early; the whole check walks the headers of its boxes, wherever its index stands
// (mp4-boxes.ts). It says nothing of the codec: what was uploaded is what is played.
import type { ByteReader } from './byte-reader.js';
import type { ByteSource } from './byte-source.js';
import { dataFormat, deliveryOf } from './formats.js';
import type { FileCheck, FileKind } from './kinds.js';
import { VIDEO_CEILING_BYTES, VIDEO_MAX_BYTES } from './limits.js';
import { FTYP_MAX_BYTES, NotAVideo, checkBoxes, checkFileType } from './mp4-boxes.js';

const FIX = 'Export the video as MP4 again; the file is cut off, damaged or another format renamed to .mp4.';

/** The refusal of a file; a read that failed is no fault of the file and is thrown on. */
function refusal(error: unknown, label: string): FileCheck {
  if (!(error instanceof NotAVideo)) throw error;
  return { ok: false, code: 'CONTENT_DATA_INVALID', message: `${label} ${error.message}.`, fix: FIX };
}

function checkHead(read: ByteReader, label: string): FileCheck {
  try {
    checkFileType(read.read(0, FTYP_MAX_BYTES), read.size);
    return { ok: true };
  } catch (error) {
    return refusal(error, label);
  }
}

async function checkWhole(source: ByteSource, label: string): Promise<FileCheck> {
  try {
    await checkBoxes(source);
    return { ok: true };
  } catch (error) {
    return refusal(error, label);
  }
}

const mp4 = dataFormat({ ext: '.mp4', validate: 'stream', headBytes: FTYP_MAX_BYTES, check: checkHead, checkWhole });

export const videoKind: FileKind = {
  id: 'video',
  formats: [mp4],
  maxBytes: VIDEO_MAX_BYTES,
  ceilingBytes: VIDEO_CEILING_BYTES,
  availability: 'allow',
  isAskedOfCatalog: true,
  keyClass: 'media',
  delivery: deliveryOf('.mp4'),
  noun: 'a video',
  tooLargeFix: 'Export it at a lower bit rate or a smaller size, or split it.',
};

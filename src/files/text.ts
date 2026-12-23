// The `text` kind: plain data files (CSV, JSON, text) a site names in `files.allow`, served as they are, UTF-8,
// whole. Never a type a browser runs or renders as a page: HTML, SVG and scripts are no kind and cannot be allowed.
import type { ByteReader } from './byte-reader.js';
import { dataFormat, deliveryOf } from './formats.js';
import type { FileCheck, FileKind } from './kinds.js';
import { TEXT_CEILING_BYTES, TEXT_MAX_BYTES } from './limits.js';

function checkUtf8(read: ByteReader, label: string): FileCheck {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(read.read(0, read.size));
    return { ok: true };
  } catch {
    const fix = 'Save the file as UTF-8 text.';
    return { ok: false, code: 'CONTENT_DATA_INVALID', message: `${label} is not UTF-8 text.`, fix };
  }
}

// Each format keeps its own extension and type: a `.json` file is never stored or served as `.csv`.
const utf8Format = (ext: string) => dataFormat({ ext, validate: 'whole', check: checkUtf8 });

export const textKind: FileKind = {
  id: 'text',
  formats: [utf8Format('.csv'), utf8Format('.json'), utf8Format('.txt')],
  maxBytes: TEXT_MAX_BYTES,
  ceilingBytes: TEXT_CEILING_BYTES,
  availability: 'allow',
  keyClass: 'media',
  delivery: deliveryOf('.csv'),
  noun: 'a data file',
  tooLargeFix: 'Make the file smaller or split it.',
};

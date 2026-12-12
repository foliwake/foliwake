// The `text` kind: plain data files (CSV, JSON, text) a site names in `files.allow`, served as they are, UTF-8.
// Never a type a browser runs or renders as a page: HTML, SVG and scripts are no kind and cannot be allowed.
import type { FileCheck, FileKind } from './kinds.js';
import { TEXT_MAX_BYTES } from './limits.js';

function checkUtf8(bytes: Uint8Array, label: string): FileCheck {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { ok: true };
  } catch {
    const fix = 'Save the file as UTF-8 text.';
    return { ok: false, code: 'CONTENT_DATA_INVALID', message: `${label} is not UTF-8 text.`, fix };
  }
}

export const textKind: FileKind = {
  id: 'text',
  extensions: ['.csv', '.json', '.txt'],
  maxBytes: TEXT_MAX_BYTES,
  availability: 'allow',
  noun: 'a data file',
  tooLargeFix: 'Make the file smaller or split it.',
  validate: checkUtf8,
};

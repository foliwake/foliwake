// The `generic` handler: plain data files a site lists in `data.allow` (CSV, JSON, text), served as they are.
// Never a type a browser runs or renders as a page: HTML, SVG and scripts are not in the list and cannot be added.
import type { FileCheck, FileHandler } from './handlers.js';
import { GENERIC_MAX_BYTES } from './limits.js';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

/** The only extensions `data.allow` may name. */
export const GENERIC_EXTENSIONS: readonly string[] = Object.keys(CONTENT_TYPES);

function checkUtf8(bytes: Uint8Array, label: string): FileCheck {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { ok: true };
  } catch {
    const fix = 'Save the file as UTF-8 text.';
    return { ok: false, code: 'CONTENT_DATA_INVALID', message: `${label} is not UTF-8 text.`, fix };
  }
}

export const genericHandler: FileHandler = {
  kind: 'generic',
  extensions: GENERIC_EXTENSIONS,
  maxBytes: GENERIC_MAX_BYTES,
  contentTypeOf: (extension) => CONTENT_TYPES[extension] ?? 'application/octet-stream',
  validate: checkUtf8,
};

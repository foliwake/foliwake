// The fields of a tar header and of its extended headers (tar.ts reads the entries): strings, numbers, pax records
// and the canonical form of a name. Every malformed field refuses the archive.
import { type AcquisitionError, fail } from './errors.js';

export const refuse = (message: string): AcquisitionError =>
  fail('SOURCE_INVALID_OUTPUT', `archive refused: ${message}`, { retryable: false });

export const cstr = (b: Uint8Array): Uint8Array => {
  const z = b.indexOf(0);
  return z === -1 ? b : b.subarray(0, z);
};
const utf8 = new TextDecoder('utf-8', { fatal: true });
export function decode(b: Uint8Array): string | null {
  try {
    return utf8.decode(b);
  } catch {
    return null;
  }
}
function text(b: Uint8Array, what: string): string {
  const out = decode(b);
  if (out === null) throw refuse(`${what} is not valid UTF-8`);
  return out;
}

/** A numeric header field: octal (NUL/space padded) or GNU base-256 (positive only). */
export function numeric(field: Uint8Array, what: string): number {
  const first = field[0] ?? 0;
  if (first & 0x80) {
    if (first !== 0x80) throw refuse(`${what}: negative or oversized base-256 number`);
    let v = 0;
    for (const b of field.subarray(1)) {
      v = v * 256 + b;
      if (v > Number.MAX_SAFE_INTEGER) throw refuse(`${what}: number too large`);
    }
    return v;
  }
  const s = Buffer.from(field)
    .toString('latin1')
    .replace(/[\0 ]+$/, '')
    .replace(/^ +/, '');
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw refuse(`${what}: not an octal number`);
  const v = Number.parseInt(s, 8);
  if (!Number.isSafeInteger(v)) throw refuse(`${what}: number too large`);
  return v;
}

/** Extended attributes of a file: their values are bytes, not text. Nothing applies them, so they are left out. */
const XATTR_KEY = /^(SCHILY|LIBARCHIVE)\.xattr\./;

/** Strict pax records: decimal lengths, no overrun, '=' present, UTF-8, no duplicate keys, bounded count. */
export function parsePax(data: Uint8Array, maxKeys: number): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let keys = 0;
  let at = 0;
  while (at < data.byteLength) {
    const sp = data.indexOf(0x20, at);
    if (sp === -1 || sp - at > 20 || sp === at) throw refuse('pax: bad record length');
    const lenText = Buffer.from(data.subarray(at, sp)).toString('latin1');
    if (!/^[1-9][0-9]*$/.test(lenText)) throw refuse('pax: bad record length');
    const len = Number(lenText);
    if (!Number.isSafeInteger(len) || at + len > data.byteLength || len < sp - at + 3 || data[at + len - 1] !== 0x0a)
      throw refuse('pax: record overruns the header');
    const record = data.subarray(sp + 1, at + len - 1);
    const eq = record.indexOf(0x3d);
    if (eq <= 0) throw refuse('pax: record without a key');
    const key = text(record.subarray(0, eq), 'pax key');
    const value = XATTR_KEY.test(key) ? '' : text(record.subarray(eq + 1), 'pax value');
    if (key.includes('\0') || value.includes('\0')) throw refuse('pax: NUL in a record');
    if (Object.hasOwn(out, key)) throw refuse(`pax: duplicate key ${JSON.stringify(key.slice(0, 64))}`);
    if (++keys > maxKeys) throw refuse(`pax: more than ${maxKeys} records in one header`);
    out[key] = value;
    at += len;
  }
  return out;
}

/** The canonical form of a usable entry path, or why it is unusable. */
export function canonicalPath(p: string, maxBytes: number): { path: string } | { skip: string } {
  if (p.length === 0) return { skip: 'empty path' };
  if (/[\u0000-\u001f\u007f\\]/.test(p)) return { skip: 'control character or backslash in a path' };
  if (p.startsWith('/')) return { skip: 'absolute path' };
  const trimmed = p.replace(/\/+$/, '');
  if (trimmed.length === 0) return { skip: 'empty path' };
  if (Buffer.byteLength(trimmed) > maxBytes) return { skip: 'path too long' };
  for (const seg of trimmed.split('/'))
    if (seg === '' || seg === '.' || seg === '..') return { skip: 'unsafe path segment' };
  return { path: trimmed };
}

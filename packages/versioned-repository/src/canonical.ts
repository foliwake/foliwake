// Canonical JSON (RFC 8785 subset) and sha256 digests (releases contract §5).
// Records use strings, safe integers, booleans, null, arrays and plain objects
// only; anything else (floats, undefined, functions, class instances) throws,
// so a record can never serialize differently on two machines.
import { createHash } from 'node:crypto';

// Input is `unknown` on purpose: typed records (interfaces) are checked here at
// runtime, which is what makes the encoding canonical.
function serialize(value: unknown, numberText: (value: number) => string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return numberText(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((item) => serialize(item, numberText)).join(',')}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new TypeError('Canonical JSON allows plain objects only');
      // RFC 8785 sorts keys by UTF-16 code units, which is JS's default sort.
      const record = value as Record<string, unknown>; // a plain object (prototype checked above)
      const keys = Object.keys(record).sort();
      return `{${keys
        .map((key) => {
          if (record[key] === undefined) throw new TypeError(`Canonical JSON: key "${key}" is undefined`);
          return `${JSON.stringify(key)}:${serialize(record[key], numberText)}`;
        })
        .join(',')}}`;
    }
    default:
      throw new TypeError(`Canonical JSON cannot encode ${typeof value}`);
  }
}

/** `sha256:<64 hex>`: digest of bytes or of a record's canonical bytes. */
export type Digest = `sha256:${string}`;

function safeInteger(value: number): string {
  if (!Number.isSafeInteger(value)) throw new TypeError(`Canonical JSON allows safe integers only, got ${value}`);
  return String(value);
}

function finiteNumber(value: number): string {
  if (!Number.isFinite(value)) throw new TypeError(`JSON has no number ${value}`);
  return JSON.stringify(value);
}

export function canonicalJson(value: unknown): string {
  return serialize(value, safeInteger);
}

/** The same form for a JSON value that authors wrote: any finite number, as RFC 8785 writes it. */
export function canonicalValueJson(value: unknown): string {
  return serialize(value, finiteNumber);
}

export function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJson(value), 'utf8');
}

export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// "sha256:<hex>" of raw bytes (bodies, files, media).
export function digestBytes(bytes: string | Uint8Array): Digest {
  return `sha256:${sha256Hex(bytes)}`;
}

// "sha256:<hex>" of a record's canonical bytes.
export function digestRecord(value: unknown): Digest {
  return digestBytes(canonicalBytes(value));
}

export function hexOf(digest: string): string {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new TypeError(`Not a sha256 digest: ${digest}`);
  return digest.slice('sha256:'.length);
}

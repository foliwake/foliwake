// Pointer files (file-layer §4): `<file name>.ptr` stands, in a source, for a blob that is already in the site's
// store. It names the bytes only (hash-only, decided 2026-12-13): their SHA-256, their size and their media type.
// Where the blob is placed is never a pointer field. A pointer is at most 1 KiB of canonical JSON with one trailing
// newline, so its diff is stable. This module reads and writes the format; it touches no store.
import { open } from 'node:fs/promises';
import path from 'node:path';

import { isNarrationSidecar } from '../content/narration.js';
import { canonicalJson } from '../shared/canonical.js';
import { COMPANIONS_SUFFIX } from './companions.js';
import { type FileFormat, type FileKind, formatOf, kindForAny } from './kinds.js';
import { preparedKindOfFile } from './prepared.js';

/** The suffix of a pointer file: `basemap.pmtiles.ptr` stands for `basemap.pmtiles`. */
export const POINTER_SUFFIX = '.ptr';
/** The schema a pointer names. */
export const POINTER_SCHEMA = 'foliwake-pointer/1';
/** The largest pointer file. */
export const POINTER_MAX_BYTES = 1024;
/** The media type a source gives a pointer file it hands over. */
export const POINTER_MEDIA_TYPE = 'application/json';

/** What a pointer says of the blob it stands for. */
export interface Pointer {
  sha256: string;
  bytes: number;
  type: string;
}

/** Why a pointer file is refused: a stable code, a plain message and how to fix it. */
export interface PointerProblem {
  code: 'CONTENT_POINTER_INVALID';
  message: string;
  fix: string;
}

export type ParsedPointer = { ok: true; pointer: Pointer } | ({ ok: false } & PointerProblem);

const SHA256_HEX = /^[0-9a-f]{64}$/;
const FIELDS = ['bytes', 'schema', 'sha256', 'type'];
const NOT_CANONICAL = 'is not written as `foliwake asset add` writes it (canonical JSON, one trailing newline)';
const REWRITE_FIX = 'Write the pointer again with `foliwake asset add <file>`; do not edit it by hand.';

/** The pointer path of a file: `<file>.ptr`. */
export const pointerPathOf = (file: string): string => `${file}${POINTER_SUFFIX}`;

/** Whether a path names a pointer file: exactly `.ptr`, lowercase, as sources and the engine look for it. */
export const isPointerPath = (file: string): boolean => file.endsWith(POINTER_SUFFIX);

/** The file a pointer path stands for: `a.mp3.ptr` → `a.mp3`. */
export const pointedPathOf = (pointerPath: string): string => pointerPath.slice(0, -POINTER_SUFFIX.length);

/** The bytes of a pointer file: canonical JSON and one trailing newline. */
export function pointerBytes(pointer: Pointer): Buffer {
  const record = { schema: POINTER_SCHEMA, sha256: pointer.sha256, bytes: pointer.bytes, type: pointer.type };
  return Buffer.from(`${canonicalJson(record)}\n`, 'utf8');
}

const invalid = (label: string, why: string): ParsedPointer => ({
  ok: false,
  code: 'CONTENT_POINTER_INVALID',
  message: `Pointer ${label} ${why}.`,
  fix: REWRITE_FIX,
});

function parsedJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasExactlyTheFields = (value: Record<string, unknown>): boolean =>
  Object.keys(value).sort().join(',') === FIELDS.join(',');

// Why the fields of a parsed record do not make a pointer; null when they do.
function fieldProblem(value: Record<string, unknown>): string | null {
  if (!hasExactlyTheFields(value)) return `must have exactly the fields ${FIELDS.join(', ')}`;
  if (value.schema !== POINTER_SCHEMA) return `names schema ${JSON.stringify(value.schema)}, not ${POINTER_SCHEMA}`;
  if (typeof value.sha256 !== 'string' || !SHA256_HEX.test(value.sha256)) {
    return 'has no sha256 of 64 lowercase hex digits';
  }
  if (!Number.isSafeInteger(value.bytes) || (value.bytes as number) < 1) return 'has no size of at least one byte';
  if (typeof value.type !== 'string' || value.type === '') return 'has no media type';
  return null;
}

/** The refusal of a pointer file larger than POINTER_MAX_BYTES, said before more of it is read. */
export const pointerTooLarge = (label: string): ParsedPointer =>
  invalid(label, `is larger than ${POINTER_MAX_BYTES} bytes`);

/** At most POINTER_MAX_BYTES + 1 bytes of the file: one more than a pointer may have tells it is too large. */
async function boundedRead(file: string): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(POINTER_MAX_BYTES + 1);
    let filled = 0;
    for (;;) {
      const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0 || filled + bytesRead === bytes.length) return bytes.subarray(0, filled + bytesRead);
      filled += bytesRead;
    }
  } finally {
    await handle.close();
  }
}

/** Reads the pointer file at `file`: never more than POINTER_MAX_BYTES + 1 bytes, whatever its size now is. */
export async function readPointerAt(file: string, label: string): Promise<ParsedPointer> {
  return parsePointer(await boundedRead(file), label);
}

/**
 * Reads a pointer file's bytes; `label` names it in a message. Exactly the four fields, and exactly the canonical
 * bytes the writer makes (no other order, spacing, duplicate key or missing newline): one pointer, one byte string.
 */
export function parsePointer(bytes: Uint8Array, label: string): ParsedPointer {
  if (bytes.byteLength > POINTER_MAX_BYTES) return pointerTooLarge(label);
  const value = parsedJson(bytes);
  if (!isRecord(value)) return invalid(label, 'is not a JSON object');
  const problem = fieldProblem(value);
  if (problem) return invalid(label, problem);
  const pointer = { sha256: value.sha256 as string, bytes: value.bytes as number, type: value.type as string };
  if (!pointerBytes(pointer).equals(bytes)) return invalid(label, NOT_CANONICAL);
  return { ok: true, pointer };
}

/** A pointer file read for the data path it stands for: its pointer, kind and format; or why it is refused. */
export type PointerFor =
  { ok: true; pointer: Pointer; kind: FileKind; format: FileFormat } | ({ ok: false } & PointerProblem);

/**
 * The one check of a pointer file for every reader (sources, `asset status`, `fetch`, `push`): the path it stands
 * for names a data kind, the file is a canonical pointer, and its type is that format's.
 */
export async function readPointerFor(pointerFile: string, dataPath: string, label: string): Promise<PointerFor> {
  const pointed = pointedFormatOf(dataPath);
  if (pointed === null)
    return {
      ok: false,
      code: 'CONTENT_POINTER_INVALID',
      message: `${label} stands for no data file kind.`,
      fix: REWRITE_FIX,
    };
  const parsed = await readPointerAt(pointerFile, label);
  if (!parsed.ok) return parsed;
  const typeProblem = pointerTypeProblem(parsed.pointer, pointed.format, label);
  return typeProblem ? { ok: false, ...typeProblem } : { ok: true, pointer: parsed.pointer, ...pointed };
}

/**
 * Whether a path is one the source layer reads as something other than a data file (data-helpers
 * `dataFileKindOf`): a companion record, a narration sidecar, a prepared companion file or a pointer. Such a path
 * never stands behind a pointer: sources look for the file itself.
 */
export function isReservedDataPath(file: string): boolean {
  const name = path.posix.basename(file);
  if (file.endsWith(COMPANIONS_SUFFIX) || isNarrationSidecar(file) || file.endsWith(POINTER_SUFFIX)) return true;
  return preparedKindOfFile(name) !== null;
}

/**
 * The kind and format of a data file a pointer may stand for, classified as the source layer does; null for a
 * reserved path (isReservedDataPath) or an extension of no data kind.
 */
export function pointedFormatOf(pointedPath: string): { kind: FileKind; format: FileFormat } | null {
  if (isReservedDataPath(pointedPath)) return null;
  const extension = path.posix.extname(pointedPath).toLowerCase();
  const kind = kindForAny(extension);
  const format = kind && formatOf(kind, extension);
  return kind && format ? { kind, format } : null;
}

/** Why a pointer's type does not fit the format of the path it stands for; null when it fits. */
export function pointerTypeProblem(pointer: Pointer, format: FileFormat, label: string): PointerProblem | null {
  if (pointer.type === format.contentType) return null;
  const expected = `${format.ext} file must be ${JSON.stringify(format.contentType)}`;
  const message = `Pointer ${label} names type ${JSON.stringify(pointer.type)}; the type of a ${expected}.`;
  return { code: 'CONTENT_POINTER_INVALID', message, fix: REWRITE_FIX };
}

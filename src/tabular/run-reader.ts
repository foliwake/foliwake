// Reads the entries of one run file of the external sort, in order, with a small bounded buffer. A run is written
// by this build, but it is read as if it could be damaged: field lengths are capped before more bytes are read,
// a malformed length is an error at once, and an entry never grows past the largest an entry can be.
import { open, type FileHandle } from 'node:fs/promises';

import { MAX_KEY_BYTES, readVarint } from '@foliwake/indexed-file';
import { LIMITS } from '@foliwake/tabular-core';

import type { SortEntry } from './external-sort.js';

export const RUN_READ_CHUNK = 65_536;
/** Varints of the format: at most 8 bytes. */
const MAX_VARINT_BYTES = 8;
/** Key, primary key, row and the four varints around them. */
const MAX_ENTRY = 2 * MAX_KEY_BYTES + LIMITS.rowBytes + 4 * MAX_VARINT_BYTES;
const FIELD_CAPS = [MAX_KEY_BYTES, MAX_KEY_BYTES, LIMITS.rowBytes];

class RunDamaged extends Error {
  constructor(rule: string) {
    super(`a run file of this build is damaged: ${rule}`);
  }
}

/** A varint at `at`, or null when the buffer ends before it does. Malformed varints throw. */
function lengthAt(buffer: Uint8Array, at: number): { value: number; next: number } | null {
  const end = Math.min(buffer.length, at + MAX_VARINT_BYTES);
  for (let i = at; i < end; i += 1) {
    if ((buffer[i]! & 0x80) === 0) return readVarint(buffer, at, 'run');
  }
  if (end - at >= MAX_VARINT_BYTES) throw new RunDamaged('a varint longer than 8 bytes');
  return null;
}

export class RunReader {
  private buffer = new Uint8Array(0);
  private start = 0;
  private position = 0;
  private done = false;

  private constructor(private readonly handle: FileHandle) {}

  static async open(file: string): Promise<RunReader> {
    return new RunReader(await open(file, 'r'));
  }

  private async fill(): Promise<void> {
    const rest = this.buffer.length - this.start;
    if (rest > MAX_ENTRY) throw new RunDamaged('an entry larger than any entry can be');
    const merged = new Uint8Array(rest + RUN_READ_CHUNK);
    merged.set(this.buffer.subarray(this.start));
    const { bytesRead } = await this.handle.read(merged, rest, RUN_READ_CHUNK, this.position);
    this.position += bytesRead;
    if (bytesRead === 0) this.done = true;
    this.buffer = merged.subarray(0, rest + bytesRead);
    this.start = 0;
  }

  /** One entry from the buffer, or null when the buffer does not hold a whole one yet. */
  private parse(): SortEntry | null {
    let at = this.start;
    const fields: Uint8Array[] = [];
    for (const cap of FIELD_CAPS) {
      const length = lengthAt(this.buffer, at);
      if (length === null) return null;
      if (length.value > cap) throw new RunDamaged('a field longer than its cap');
      if (length.next + length.value > this.buffer.length) return null;
      fields.push(this.buffer.slice(length.next, length.next + length.value));
      at = length.next + length.value;
    }
    const ordinal = lengthAt(this.buffer, at);
    if (ordinal === null) return null;
    if (fields[0]!.length === 0 || fields[2]!.length === 0 || ordinal.value === 0) {
      throw new RunDamaged('an entry without a key, a row or a row number');
    }
    this.start = ordinal.next;
    return { key: fields[0]!, primaryKey: fields[1]!, row: fields[2]!, ordinal: ordinal.value };
  }

  async next(): Promise<SortEntry | null> {
    for (;;) {
      const entry = this.parse();
      if (entry !== null) return entry;
      if (this.done) {
        if (this.start < this.buffer.length) throw new RunDamaged('it ends inside an entry');
        return null;
      }
      await this.fill();
    }
  }

  close(): Promise<void> {
    return this.handle.close();
  }
}

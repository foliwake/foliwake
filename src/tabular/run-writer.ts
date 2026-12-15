// Writes run files of the external sort through one fixed 64 KiB buffer: an entry's parts are copied into it and
// the buffer is written when full, so a spill or a merge holds no list of small objects.
import { open, type FileHandle } from 'node:fs/promises';

import { encodeVarint } from '@foliwake/indexed-file';

import type { SortEntry } from './external-sort.js';
import { writeAll } from './write-all.js';

const BUFFER = 65_536;

/** The run-file form of an entry: key, primary key and row, each after its varint length, then the ordinal. */
export function encodeEntry(entry: SortEntry): Uint8Array[] {
  const { key, primaryKey, row } = entry;
  const lengths = [key, primaryKey, row].map((part) => encodeVarint(part.length));
  return [lengths[0]!, key, lengths[1]!, primaryKey, lengths[2]!, row, encodeVarint(entry.ordinal)];
}

export class RunWriter {
  private readonly buffer = new Uint8Array(BUFFER);
  private used = 0;

  private constructor(private readonly handle: FileHandle) {}

  static async create(file: string): Promise<RunWriter> {
    return new RunWriter(await open(file, 'wx', 0o600));
  }

  async add(entry: SortEntry): Promise<void> {
    for (const part of encodeEntry(entry)) await this.put(part);
  }

  private async put(part: Uint8Array): Promise<void> {
    if (this.used + part.length > BUFFER) await this.flush();
    if (part.length > BUFFER) return writeAll(this.handle, part);
    this.buffer.set(part, this.used);
    this.used += part.length;
  }

  private async flush(): Promise<void> {
    if (this.used > 0) await writeAll(this.handle, this.buffer.subarray(0, this.used));
    this.used = 0;
  }

  /** Writes what is left and closes the file; the file is closed also when the last write fails. */
  async close(): Promise<void> {
    try {
      await this.flush();
    } finally {
      await this.handle.close();
    }
  }

  /** Closes the file without writing more (after a failure). */
  async abandon(): Promise<void> {
    await this.handle.close();
  }
}

/** Writes `entries` as one run file. */
export async function writeRunFile(file: string, entries: AsyncIterable<SortEntry> | Iterable<SortEntry>) {
  const writer = await RunWriter.create(file);
  try {
    for await (const entry of entries) await writer.add(entry);
  } catch (error) {
    await writer.abandon();
    throw error;
  }
  await writer.close();
}

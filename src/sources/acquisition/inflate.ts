// Strict gunzip with an inflate guard (GA-6 evaluation §4 items 7–8).
//
// - exactly ONE gzip member, as `git archive` and the forges produce it: the
//   header is parsed here (magic, method 8, no reserved flags, bounded
//   optional fields), the deflate stream is inflated by node:zlib (raw), and
//   the 8-byte trailer (CRC-32 and size mod 2^32) must follow it exactly: a
//   second member or any trailing byte refuses the archive;
// - inflated bytes are capped (`maxInflatedBytes`), and the inflate ratio is
//   capped (`maxRatio`) once more than `ratioAfterBytes` were inflated;
// - output is pulled with back-pressure (memory independent of the archive);
// - cancellation and errors destroy the inflater and the source stream;
//   damaged data is SOURCE_INVALID_OUTPUT, caps SOURCE_LIMIT_EXCEEDED,
//   errors of the source stream that are AcquisitionErrors pass through.
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';

import { AcquisitionError, cancelled, fail } from './errors.js';

export interface InflateLimits {
  maxInflatedBytes: number;
  maxRatio: number;
  /** The ratio is checked once this many bytes were inflated (default 1 MiB). */
  ratioAfterBytes?: number;
}

const refuse = (message: string): AcquisitionError => fail('SOURCE_INVALID_OUTPUT', `archive refused: ${message}`, { retryable: false });
const MAX_HEADER_BYTES = 64 * 1024;

export interface InflateStats {
  compressed: number;
  inflated: number;
}

// The gzip header length when `b` holds all of it; null when more bytes are needed.
function headerLength(b: Buffer): number | null {
  if (b.byteLength < 10) return null;
  if (b[0] !== 0x1f || b[1] !== 0x8b) throw refuse('not gzip data');
  if (b[2] !== 8) throw refuse('gzip compression method is not deflate');
  const flags = b[3] as number;
  if (flags & 0xe0) throw refuse('gzip header has reserved flags');
  let at = 10;
  if (flags & 0x04) {
    if (b.byteLength < at + 2) return null;
    at += 2 + b.readUInt16LE(at);
    if (b.byteLength < at) return null;
  }
  for (const flag of [0x08, 0x10]) {
    if (!(flags & flag)) continue;
    const z = b.indexOf(0, at);
    if (z === -1) return null;
    at = z + 1;
  }
  if (flags & 0x02) {
    if (b.byteLength < at + 2) return null;
    at += 2;
  }
  return at;
}

/**
 * Inflates one gzip member from `source` (destroyed when the iteration ends
 * early or fails). `stats` is updated as data flows (compressed/inflated).
 */
export async function* gunzipStrict(source: Readable, limits: InflateLimits, signal?: AbortSignal, stats: InflateStats = { compressed: 0, inflated: 0 }): AsyncGenerator<Buffer, void, undefined> {
  const ratioAfter = limits.ratioAfterBytes ?? 1024 * 1024;
  const inflater = zlib.createInflateRaw();
  let header: Buffer | null = Buffer.alloc(0);
  let fed = 0; // deflate bytes written (after the header)
  const tail = Buffer.alloc(8);
  let tailFill = 0;
  let inflaterEnded = false;
  // Running CRC-32 of the inflated output (zlib.crc32, Node >= 22.2).
  let crc = 0;
  inflater.on('end', () => {
    inflaterEnded = true;
  });
  const keepTail = (bytes: Buffer): void => {
    if (bytes.byteLength >= 8) {
      bytes.copy(tail, 0, bytes.byteLength - 8);
      tailFill = 8;
      return;
    }
    const keep = Math.min(tailFill, 8 - bytes.byteLength);
    tail.copy(tail, 0, tailFill - keep, tailFill);
    bytes.copy(tail, keep);
    tailFill = keep + bytes.byteLength;
  };
  const onAbort = (): void => {
    inflater.destroy(cancelled());
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  let pumpError: AcquisitionError | null = null;
  const pump = (async (): Promise<void> => {
    for await (const raw of source as AsyncIterable<Buffer>) {
      if (signal?.aborted) throw cancelled();
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      stats.compressed += chunk.byteLength;
      let body = chunk;
      if (header !== null) {
        const pending: Buffer = Buffer.concat([header, chunk]);
        const length = headerLength(pending);
        if (length === null) {
          if (pending.byteLength > MAX_HEADER_BYTES) throw refuse('gzip header too long');
          header = pending;
          continue;
        }
        header = null;
        body = pending.subarray(length);
      }
      if (body.byteLength === 0) continue;
      keepTail(body);
      fed += body.byteLength;
      if (inflaterEnded) {
        // After the deflate stream: only the 8-byte trailer may follow.
        if (fed - inflater.bytesWritten > 8) throw refuse('data after the gzip member (a second member or trailing bytes)');
        continue;
      }
      if (!inflater.write(body)) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            inflater.off('drain', done);
            inflater.off('close', done);
            resolve();
          };
          inflater.on('drain', done);
          inflater.on('close', done);
        });
      }
    }
    if (header !== null) throw refuse('truncated gzip header');
    inflater.end();
  })().catch((error: unknown): void => {
    pumpError = error instanceof AcquisitionError ? error : signal?.aborted ? cancelled() : fail('SOURCE_UNAVAILABLE', 'the archive download was interrupted', { retryable: true });
    inflater.destroy(error instanceof AcquisitionError ? error : signal?.aborted ? cancelled() : fail('SOURCE_UNAVAILABLE', 'the archive download was interrupted', { retryable: true }));
  });
  let finished = false;
  try {
    try {
      for await (const out of inflater as AsyncIterable<Buffer>) {
        stats.inflated += out.byteLength;
        crc = zlib.crc32(out, crc);
        if (stats.inflated > limits.maxInflatedBytes) throw fail('SOURCE_LIMIT_EXCEEDED', `the archive inflates beyond ${limits.maxInflatedBytes} bytes`, { retryable: false });
        if (stats.inflated > ratioAfter && stats.inflated / Math.max(1, stats.compressed) > limits.maxRatio) throw fail('SOURCE_LIMIT_EXCEEDED', `the archive's inflate ratio is above ${limits.maxRatio}:1`, { retryable: false });
        yield out;
      }
    } catch (error) {
      if (error instanceof AcquisitionError) throw error;
      if (signal?.aborted) throw cancelled();
      throw refuse('damaged gzip data');
    }
    await pump;
    if (pumpError) throw pumpError;
    if (signal?.aborted) throw cancelled();
    // Exactly the trailer after the deflate stream: CRC-32 and ISIZE of what was inflated.
    if (fed - inflater.bytesWritten !== 8 || tailFill !== 8) throw refuse(fed - inflater.bytesWritten < 8 ? 'truncated gzip trailer' : 'data after the gzip member (a second member or trailing bytes)');
    if (tail.readUInt32LE(0) !== crc >>> 0) throw refuse('gzip CRC mismatch');
    if (tail.readUInt32LE(4) !== stats.inflated % 2 ** 32) throw refuse('gzip size mismatch');
    finished = true;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!finished) {
      inflater.destroy();
      source.destroy();
    }
  }
}

// Hardened streaming tar reader (in-house, no dependency; GA-6 evaluation
// `phase-5s-tar-parser-evaluation.md` §4, ported from the spike with the
// listed fixes).
//
// The parser is NOT a trust boundary for content: every byte the engine
// keeps must hash to a blob OID of the verified Git tree; a misread entry
// costs at most a repair download. What the parser guarantees:
// - bounded resources: entry count, extended-header bytes, pax keys, path
//   length and trailing bytes are capped; the size of every entry is known
//   before its data; buffering is a chunk queue (linear in the input, also
//   with 1-byte chunks); duplicate paths are tracked only where the handler
//   asks (the configured subfolder), so memory does not grow with entries
//   outside it;
// - nothing is materialised: the handler gets a header and may return a sink
//   for a regular file's bytes; links, devices and FIFOs never get a sink;
//   modes, owners and times are never applied;
// - fail-closed framing: truncation, a missing end marker, a header checksum
//   mismatch, a v7 header, GNU sparse (typeflag S, pax GNU.sparse.*), a
//   malformed or duplicated pax record, two extended headers for one entry,
//   more than one global header, size/path in the global header, non-zero
//   data after the end marker → SOURCE_INVALID_OUTPUT; a cap →
//   SOURCE_LIMIT_EXCEEDED; an abort → SOURCE_CANCELLED. Any other exception
//   (a bug) becomes SOURCE_INVALID_OUTPUT "archive parser failure"; errors of
//   the source stream that already are AcquisitionErrors pass through;
// - on any failure an open sink is aborted (never ended), and end() is
//   called only after exactly `size` bytes;
// - entries whose name is unusable (not UTF-8, control characters,
//   backslash, absolute, empty/"."/".." segments, too long) are SKIPPED and
//   counted, never handed to the handler: tree verification and per-file
//   repair cover them (no content is excluded silently, GA-2).
// Accepted formats: what `git archive` writes (ustar + pax `x`, one `g` with
// `comment=<commit>`) and GNU long name/link (`L`/`K`) for robustness.
import { AcquisitionError, cancelled, fail } from './errors.js';

export interface TarLimits {
  /** Real entries (extended headers not counted). */
  maxEntries: number;
  /** Bytes of one extended header (pax `x`/`g`, GNU `L`/`K`). */
  maxPaxBytes: number;
  /** Zero bytes allowed after the end-of-archive marker. */
  maxTrailingBytes: number;
  /** Records in one pax header. */
  maxPaxKeys: number;
  /** UTF-8 bytes of one entry path. */
  maxPathBytes: number;
}

export const DEFAULT_TAR_LIMITS: Readonly<TarLimits> = Object.freeze({ maxEntries: 200_000, maxPaxBytes: 1024 * 1024, maxTrailingBytes: 1024 * 1024, maxPaxKeys: 64, maxPathBytes: 4096 });

export type Kind = 'file' | 'dir' | 'symlink' | 'hardlink' | 'other';

export interface EntryHeader {
  /** Canonical: no trailing slash. */
  path: string;
  kind: Kind;
  size: number;
  mode: number;
  linkname: string | null;
  typeflag: string;
}

export interface Sink {
  write(chunk: Uint8Array): void | Promise<void>;
  /** Called only after exactly `size` bytes were written. */
  end(): void | Promise<void>;
  /** Called instead of end() when the archive fails or is cancelled (e.g. delete the temp file). */
  abort(): void | Promise<void>;
}

export interface TarHandler {
  onGlobal(pax: Readonly<Record<string, string>>): void;
  /** A sink only for kind 'file' (returned sinks of other kinds are ignored). */
  onEntry(header: EntryHeader): Sink | null | Promise<Sink | null>;
  /** True when duplicates of this path must refuse the archive (default: false, nothing is remembered). */
  trackDuplicate?(path: string): boolean;
  /** An entry that was not handed over (unusable name), with the reason. */
  onSkipped?(reason: string): void;
}

/**
 * What the reader buffered: the most chunks it held at once, and the bytes it
 * copied (header blocks and extended headers only; entry data is passed on
 * uncopied). Both stay bounded/linear whatever the chunk size.
 */
export interface BufferingStats {
  peakQueuedChunks: number;
  copiedBytes: number;
}

const refuse = (message: string): AcquisitionError => fail('SOURCE_INVALID_OUTPUT', `archive refused: ${message}`, { retryable: false });

// Linear buffering: a queue of chunks and an offset into the first one.
class Reader {
  readonly #it: AsyncIterator<Uint8Array>;
  readonly #signal: AbortSignal | undefined;
  #chunks: Uint8Array[] = [];
  #offset = 0;
  #available = 0;
  #done = false;
  #peakChunks = 0;
  #copiedBytes = 0;

  constructor(source: AsyncIterable<Uint8Array>, signal: AbortSignal | undefined) {
    this.#it = source[Symbol.asyncIterator]();
    this.#signal = signal;
  }

  /** The buffering cost so far (deterministic for a given input and chunking). */
  get stats(): BufferingStats {
    return { peakQueuedChunks: this.#peakChunks, copiedBytes: this.#copiedBytes };
  }

  /** Ends the source early (its finally blocks run: an inflater and a socket are released). */
  async close(): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    try {
      await this.#it.return?.();
    } catch {
      // the source's own cleanup failed: nothing more to do
    }
  }

  async #fill(): Promise<boolean> {
    if (this.#done) return false;
    if (this.#signal?.aborted) throw cancelled();
    const next = await this.#it.next();
    if (this.#signal?.aborted) throw cancelled();
    if (next.done) {
      this.#done = true;
      return false;
    }
    const chunk = next.value;
    if (!(chunk instanceof Uint8Array)) throw refuse('the archive stream yielded no bytes');
    if (chunk.byteLength > 0) {
      this.#chunks.push(chunk);
      this.#available += chunk.byteLength;
      if (this.#chunks.length > this.#peakChunks) this.#peakChunks = this.#chunks.length;
    }
    return true;
  }

  #take(n: number, into: Uint8Array | null, at = 0): void {
    // The queue holds at most two chunks (read() and pass() refill only when it is drained), so shift() is O(1).
    let left = n;
    while (left > 0) {
      const first = this.#chunks[0] as Uint8Array;
      const take = Math.min(left, first.byteLength - this.#offset);
      if (into) {
        into.set(first.subarray(this.#offset, this.#offset + take), at + (n - left));
        this.#copiedBytes += take;
      }
      this.#offset += take;
      this.#available -= take;
      left -= take;
      if (this.#offset === first.byteLength) {
        this.#chunks.shift();
        this.#offset = 0;
      }
    }
  }

  /**
   * Exactly n bytes; null at a clean end (nothing left); a partial block is truncation.
   * Bytes are copied out as each chunk arrives, so the queue never holds more
   * than one chunk: queueing all n bytes first made an extended header of n
   * bytes in 1-byte chunks quadratic (Array#shift on an n-element queue moves
   * the whole backing store once it no longer fits a regular heap page).
   */
  async read(n: number): Promise<Buffer | null> {
    while (this.#available === 0) if (!(await this.#fill())) return null; // (empty chunks are skipped)
    const out = Buffer.allocUnsafe(n);
    let got = 0;
    for (;;) {
      const take = Math.min(n - got, this.#available);
      this.#take(take, out, got);
      got += take;
      if (got === n) return out;
      if (!(await this.#fill())) throw refuse('truncated archive');
    }
  }

  /** Passes n bytes in pieces (no copy) to `piece`, or skips them (null). */
  async pass(n: number, piece: ((bytes: Uint8Array) => void | Promise<void>) | null): Promise<void> {
    let left = n;
    while (left > 0) {
      if (this.#available === 0 && !(await this.#fill())) throw refuse('truncated archive (entry data)');
      if (this.#available === 0) continue;
      const first = this.#chunks[0] as Uint8Array;
      const take = Math.min(left, first.byteLength - this.#offset);
      const bytes = first.subarray(this.#offset, this.#offset + take);
      this.#take(take, null);
      left -= take;
      if (piece) await piece(bytes);
      if (this.#signal?.aborted) throw cancelled();
    }
  }

  /** Everything after the end marker: zeros only, at most `max` bytes. */
  async trailing(max: number): Promise<void> {
    let n = 0;
    for (;;) {
      while (this.#chunks.length > 0) {
        const first = this.#chunks.shift() as Uint8Array;
        const rest = first.subarray(this.#offset);
        this.#offset = 0;
        n += rest.byteLength;
        if (n > max) throw refuse('more data after the end-of-archive marker than allowed');
        for (const b of rest) if (b !== 0) throw refuse('non-zero data after the end-of-archive marker');
      }
      this.#available = 0;
      if (!(await this.#fill())) return;
    }
  }
}

const cstr = (b: Uint8Array): Uint8Array => {
  const z = b.indexOf(0);
  return z === -1 ? b : b.subarray(0, z);
};
const utf8 = new TextDecoder('utf-8', { fatal: true });
function decode(b: Uint8Array): string | null {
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
  const s = Buffer.from(field).toString('latin1').replace(/[\0 ]+$/, '').replace(/^ +/, '');
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw refuse(`${what}: not an octal number`);
  const v = Number.parseInt(s, 8);
  if (!Number.isSafeInteger(v)) throw refuse(`${what}: number too large`);
  return v;
}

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
    if (!Number.isSafeInteger(len) || at + len > data.byteLength || len < sp - at + 3 || data[at + len - 1] !== 0x0a) throw refuse('pax: record overruns the header');
    const record = data.subarray(sp + 1, at + len - 1);
    const eq = record.indexOf(0x3d);
    if (eq <= 0) throw refuse('pax: record without a key');
    const key = text(record.subarray(0, eq), 'pax key');
    const value = text(record.subarray(eq + 1), 'pax value');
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
  for (const seg of trimmed.split('/')) if (seg === '' || seg === '.' || seg === '..') return { skip: 'unsafe path segment' };
  return { path: trimmed };
}

const KIND: Readonly<Record<string, Kind>> = { '0': 'file', '\0': 'file', '7': 'file', '5': 'dir', '2': 'symlink', '1': 'hardlink' };

/**
 * Parses a tar stream, handing usable entries to `handler`. Resolves when the
 * end-of-archive marker and only zeros (within the limit) followed.
 */
export async function parseTar(source: AsyncIterable<Uint8Array>, handler: TarHandler, limits: TarLimits = DEFAULT_TAR_LIMITS, signal?: AbortSignal): Promise<{ entries: number; skipped: number; buffering: BufferingStats }> {
  let open: Sink | null = null;
  const reader = new Reader(source, signal);
  try {
    const counts = await parseLoop(reader, handler, limits, signal, (sink) => {
      open = sink;
    });
    return { ...counts, buffering: reader.stats };
  } catch (error) {
    await reader.close();
    const sink = open as Sink | null;
    if (sink) {
      try {
        await sink.abort();
      } catch {
        // the abort of a sink never hides the failure
      }
    }
    if (signal?.aborted && !(error instanceof AcquisitionError && error.code !== 'SOURCE_CANCELLED')) throw cancelled();
    if (error instanceof AcquisitionError) throw error;
    throw fail('SOURCE_INVALID_OUTPUT', 'archive refused: archive parser failure', { retryable: false });
  }
}

async function parseLoop(r: Reader, handler: TarHandler, limits: TarLimits, signal: AbortSignal | undefined, setOpen: (sink: Sink | null) => void): Promise<{ entries: number; skipped: number }> {
  const seen = new Set<string>();
  let entries = 0;
  let skipped = 0;
  let globals = 0;
  // A global header must be followed by an entry (like a local one); git archive always writes entries after it.
  let globalPending = false;
  let localPax: Record<string, string> | null = null;
  let longName: Uint8Array | null = null;
  let longLink: Uint8Array | null = null;
  for (;;) {
    if (signal?.aborted) throw cancelled();
    const h = await r.read(512);
    if (h === null) throw refuse('the archive ended without the end-of-archive marker');
    if (h.every((b) => b === 0)) {
      const h2 = await r.read(512);
      if (h2 === null || !h2.every((b) => b === 0)) throw refuse('a single zero block inside the archive');
      if (localPax || longName || longLink || globalPending) throw refuse('an extended header without an entry');
      await r.trailing(limits.maxTrailingBytes);
      return { entries, skipped };
    }
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 0x20 : (h[i] as number);
    if (numeric(h.subarray(148, 156), 'checksum') !== sum) throw refuse('header checksum mismatch');
    const magic = h.subarray(257, 265).toString('latin1');
    const posix = magic === 'ustar\u000000';
    if (!posix && magic !== 'ustar  \u0000') throw refuse('not a ustar, pax or GNU tar header (v7 and unknown formats are refused)');
    const typeflag = String.fromCharCode(h[156] as number);
    let size = numeric(h.subarray(124, 136), 'size');
    // Fields never used are still checked: garbage in a numeric field refuses the header (fail closed).
    const mode = numeric(h.subarray(100, 108), 'mode');
    numeric(h.subarray(108, 116), 'uid');
    numeric(h.subarray(116, 124), 'gid');
    numeric(h.subarray(136, 148), 'mtime');
    numeric(h.subarray(329, 337), 'devmajor');
    numeric(h.subarray(337, 345), 'devminor');
    if (typeflag === 'S') throw refuse('GNU sparse entries are refused');
    if (typeflag === 'X') throw refuse('Solaris extended headers are refused');
    if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L' || typeflag === 'K') {
      if (size > limits.maxPaxBytes) throw fail('SOURCE_LIMIT_EXCEEDED', `archive refused: an extended header of ${size} bytes (limit ${limits.maxPaxBytes})`, { retryable: false });
      const padded = size + ((512 - (size % 512)) % 512);
      const block = padded === 0 ? Buffer.alloc(0) : ((await r.read(padded)) ?? Buffer.alloc(0));
      if (block.byteLength !== padded) throw refuse('truncated archive (extended header)');
      // The padding of an extended header is zeros (other readers parse records up to the first NUL).
      if (!block.subarray(size).every((b) => b === 0)) throw refuse('non-zero padding after an extended header');
      const data = block.subarray(0, size);
      if (typeflag === 'x') {
        if (localPax) throw refuse('two pax headers for one entry');
        localPax = parsePax(data, limits.maxPaxKeys);
        for (const key of Object.keys(localPax)) if (key.startsWith('GNU.sparse.')) throw refuse('GNU sparse pax records are refused');
      } else if (typeflag === 'g') {
        if (++globals > 1) throw refuse('more than one pax global header');
        const global = parsePax(data, limits.maxPaxKeys);
        for (const key of ['path', 'size', 'linkpath']) if (Object.hasOwn(global, key)) throw refuse(`pax global header with "${key}" is refused`);
        for (const key of Object.keys(global)) if (key.startsWith('GNU.sparse.')) throw refuse('GNU sparse pax records are refused');
        globalPending = true;
        handler.onGlobal(Object.freeze({ ...global }));
      } else if (typeflag === 'L') {
        if (longName !== null) throw refuse('two GNU long names for one entry');
        longName = Buffer.from(cstr(data));
      } else {
        if (longLink !== null) throw refuse('two GNU long link names for one entry');
        longLink = Buffer.from(cstr(data));
      }
      continue;
    }
    if (++entries > limits.maxEntries) throw fail('SOURCE_LIMIT_EXCEEDED', `archive has more than ${limits.maxEntries} entries`, { retryable: false });
    // Name: pax path > GNU long name > ustar prefix/name (a pax header wins over L, documented).
    let rawName: string | null;
    if (localPax?.path !== undefined) rawName = localPax.path;
    else if (longName !== null) rawName = decode(longName);
    else {
      const base = decode(cstr(h.subarray(0, 100)));
      const prefix = posix ? decode(cstr(h.subarray(345, 500))) : '';
      rawName = base === null || prefix === null ? null : prefix ? `${prefix}/${base}` : base;
    }
    if (localPax?.size !== undefined) {
      if (!/^(0|[1-9][0-9]{0,15})$/.test(localPax.size) || !Number.isSafeInteger(Number(localPax.size))) throw refuse('pax size is not a decimal number');
      size = Number(localPax.size);
    }
    let linkname: string | null = null;
    if (localPax?.linkpath !== undefined) linkname = localPax.linkpath;
    else if (longLink !== null) linkname = decode(longLink);
    else {
      const l = cstr(h.subarray(157, 257));
      if (l.byteLength) linkname = decode(l);
    }
    localPax = null;
    longName = null;
    longLink = null;
    globalPending = false;
    // Old-tar convention (also Python's tarfile): a NUL typeflag whose name ends with '/' is a directory.
    const kind: Kind = typeflag === '\0' && rawName?.endsWith('/') ? 'dir' : (KIND[typeflag] ?? 'other');
    // Links, directories, devices and FIFOs carry no data (git archive writes size 0); data there is a framing differential.
    if (size > 0 && (kind === 'dir' || kind === 'symlink' || kind === 'hardlink' || typeflag === '3' || typeflag === '4' || typeflag === '6')) throw refuse(`a ${kind === 'other' ? 'device or FIFO' : kind} entry with data`);
    const pad = (512 - (size % 512)) % 512;
    const canonical = rawName === null ? { skip: 'a name that is not valid UTF-8' } : canonicalPath(rawName, limits.maxPathBytes);
    if ('skip' in canonical || (kind !== 'dir' && rawName?.endsWith('/'))) {
      skipped += 1;
      handler.onSkipped?.('skip' in canonical ? canonical.skip : 'a non-directory entry with a trailing slash');
      await r.pass(size + pad, null);
      continue;
    }
    const path = canonical.path;
    if (handler.trackDuplicate?.(path)) {
      if (seen.has(path)) throw refuse(`duplicate path ${JSON.stringify(path.slice(0, 200))}`);
      seen.add(path);
    }
    const header: EntryHeader = Object.freeze({ path, kind, size, mode, linkname, typeflag });
    const offered = await handler.onEntry(header);
    const sink = kind === 'file' ? offered : null;
    setOpen(sink);
    await r.pass(size, sink ? (bytes) => sink.write(bytes) : null);
    if (sink) {
      setOpen(null);
      await sink.end();
    }
    if (pad) await r.pass(pad, null);
  }
}

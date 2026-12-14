// A SHA-256 (FIPS 180-4) whose state can be saved and loaded again, for uploads that resume on another server
// process (file-layer §6.2: the running hash of a multipart upload lives in its session record in the store).
// node:crypto has no exportable state, so the compression function is here. The state is saved only between
// whole 64-byte blocks: an upload's parts are a multiple of 64 bytes, so nothing is ever buffered across a save.
// Tests compare it with node:crypto on random inputs (test/shared/resumable-sha256.test.js).

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

const INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

const BLOCK = 64;

/** What a saved hash holds: the eight words and how many bytes went in (always whole blocks). */
export interface SavedSha256 {
  words: number[];
  bytes: number;
}

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

// The message schedule of one block, read big-endian.
function schedule(w: Uint32Array, data: Uint8Array, at: number): void {
  for (let i = 0; i < 16; i++) {
    const j = at + i * 4;
    w[i] = (data[j]! << 24) | (data[j + 1]! << 16) | (data[j + 2]! << 8) | data[j + 3]!;
  }
  for (let i = 16; i < 64; i++) {
    const a = w[i - 15]!;
    const b = w[i - 2]!;
    const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
    const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
    w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
  }
}

// The 64 rounds over one scheduled block, added into `h`.
function compress(h: Uint32Array, w: Uint32Array): void {
  let a = h[0]!;
  let b = h[1]!;
  let c = h[2]!;
  let d = h[3]!;
  let e = h[4]!;
  let f = h[5]!;
  let g = h[6]!;
  let hh = h[7]!;
  for (let i = 0; i < 64; i++) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const t1 = (hh + s1 + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    hh = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  addInto(h, [a, b, c, d, e, f, g, hh]);
}

function addInto(h: Uint32Array, words: readonly number[]): void {
  for (let i = 0; i < 8; i++) h[i] = (h[i]! + words[i]!) | 0;
}

/** A running SHA-256: update with any pieces, save between whole blocks, digest at the end. */
export class ResumableSha256 {
  private readonly h: Uint32Array;
  private readonly w = new Uint32Array(64);
  private readonly pending = new Uint8Array(BLOCK);
  private pendingBytes = 0;
  private total: number;

  constructor(saved?: SavedSha256) {
    if (saved !== undefined) checkSaved(saved);
    this.h = new Uint32Array(saved?.words ?? INITIAL);
    this.total = saved?.bytes ?? 0;
  }

  /** How many bytes went in. */
  get bytes(): number {
    return this.total;
  }

  update(data: Uint8Array): this {
    this.total += data.length;
    let at = 0;
    if (this.pendingBytes > 0) at = this.fillPending(data);
    if (this.pendingBytes > 0) return this; // the piece did not fill the block
    for (; at + BLOCK <= data.length; at += BLOCK) this.block(data, at);
    this.pending.set(data.subarray(at), 0);
    this.pendingBytes = data.length - at;
    return this;
  }

  /** The state, which only exists between whole blocks. */
  save(): SavedSha256 {
    if (this.pendingBytes !== 0) throw new RangeError(`a SHA-256 is saved between whole blocks; ${this.total} bytes`);
    return { words: [...this.h], bytes: this.total };
  }

  /** The lowercase hex digest; the hash cannot be updated afterwards. */
  hex(): string {
    const tail = finalBlocks(this.pending.subarray(0, this.pendingBytes), this.total);
    for (let at = 0; at < tail.length; at += BLOCK) this.block(tail, at);
    return [...this.h].map((word) => word.toString(16).padStart(8, '0')).join('');
  }

  private fillPending(data: Uint8Array): number {
    const taken = Math.min(BLOCK - this.pendingBytes, data.length);
    this.pending.set(data.subarray(0, taken), this.pendingBytes);
    this.pendingBytes += taken;
    if (this.pendingBytes === BLOCK) {
      this.block(this.pending, 0);
      this.pendingBytes = 0;
    }
    return taken;
  }

  private block(data: Uint8Array, at: number): void {
    schedule(this.w, data, at);
    compress(this.h, this.w);
  }
}

// The padding: the rest, 0x80, zeros, and the length in bits (big-endian, 64 bits).
function finalBlocks(rest: Uint8Array, total: number): Uint8Array {
  const length = rest.length + 9 <= BLOCK ? BLOCK : 2 * BLOCK;
  const tail = new Uint8Array(length);
  tail.set(rest, 0);
  tail[rest.length] = 0x80;
  const view = new DataView(tail.buffer);
  view.setUint32(length - 8, Math.floor(total / 0x20000000), false);
  view.setUint32(length - 4, (total * 8) >>> 0, false);
  return tail;
}

function checkSaved({ words, bytes }: SavedSha256): void {
  const isWord = (word: unknown) => Number.isInteger(word) && (word as number) >= 0 && (word as number) <= 0xffffffff;
  const wordsOk = Array.isArray(words) && words.length === 8 && words.every(isWord);
  const bytesOk = Number.isSafeInteger(bytes) && bytes >= 0 && bytes % BLOCK === 0;
  if (!wordsOk || !bytesOk) throw new TypeError('not a saved SHA-256 state');
}

// MP4 files for tests. `MOVING_SQUARE` is a real one that browsers play: 30 seconds of a white square on blue, H.264,
// 320 × 180, its index at the end. The others are made of boxes: enough for a check, and nothing to play.
import { readFileSync } from 'node:fs';

const FIXTURE = new URL('../fixtures/video/moving-square.mp4', import.meta.url);

export const MOVING_SQUARE = readFileSync(FIXTURE);

const uint32 = (value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

/** A box; `size`: what its header says of its length instead of the truth. */
export function box(type, payload = [], { size } = {}) {
  const inside = Buffer.concat([payload].flat().map((part) => Buffer.from(part)));
  return Buffer.concat([uint32(size ?? inside.length + 8), Buffer.from(type, 'latin1'), inside]);
}

/** A box whose length is told in 64 bits. */
export function longBox(type, payload = [], { size } = {}) {
  const inside = Buffer.concat([payload].flat().map((part) => Buffer.from(part)));
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(size ?? inside.length + 16));
  return Buffer.concat([uint32(1), Buffer.from(type, 'latin1'), length, inside]);
}

export const ftyp = (major = 'isom', compatible = ['iso2', 'avc1', 'mp41']) =>
  box('ftyp', [Buffer.from(major), uint32(512), Buffer.from(compatible.join(''))]);

/** A track that says it holds `handler`: `vide`, `soun`. */
export const track = (handler = 'vide') =>
  box('trak', [
    box('tkhd', [Buffer.alloc(12)]),
    box('mdia', [box('mdhd', [Buffer.alloc(8)]), box('hdlr', [Buffer.alloc(8), handler, Buffer.alloc(12)])]),
  ]);

export const moov = (...tracks) => box('moov', [box('mvhd', [Buffer.alloc(20)]), ...tracks]);

/** The smallest file that is taken; `mark` gives it bytes of its own. */
export const smallVideo = (mark = '') => Buffer.concat([ftyp(), box('mdat', [mark]), moov(track())]);

/**
 * `MOVING_SQUARE` with `bytes` of nothing between its pictures and its index: it plays as before, and a player has to
 * ask for the end of the file by its range. `mark` gives it bytes of its own.
 */
export function stretched(bytes, mark = '') {
  const at = MOVING_SQUARE.indexOf('moov') - 4;
  const nothing = Buffer.alloc(bytes);
  nothing.write(mark);
  return Buffer.concat([MOVING_SQUARE.subarray(0, at), box('free', [nothing]), MOVING_SQUARE.subarray(at)]);
}

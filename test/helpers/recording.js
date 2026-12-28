// An MP3 that players play: silent frames of MPEG 1 Layer III, 128 kbit/s at 44.1 kHz, 26 ms each.
const FRAME_BYTES = 417;
const FRAME_SECONDS = 1152 / 44_100;

/** A silent recording of about `seconds`; `mark` gives it bytes of its own (they stand where a decoder skips them). */
export function recording(seconds, mark = '') {
  const frame = Buffer.alloc(FRAME_BYTES);
  frame.set([0xff, 0xfb, 0x90, 0x64]);
  const bytes = Buffer.concat(Array.from({ length: Math.ceil(seconds / FRAME_SECONDS) }, () => frame));
  bytes.write(mark, FRAME_BYTES - mark.length);
  return bytes;
}

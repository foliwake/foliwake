// A deterministic random source: one seed gives the same sequence on every machine (sfc32, seeded from
// SHA-256 of the seed text). The generator draws everything it decides from one of these.
import { createHash } from 'node:crypto';

/** A generator of numbers in [0, 1) for `seed`; `fork(name)` gives an independent one for a named purpose. */
export function randomOf(seed) {
  const words = createHash('sha256').update(String(seed)).digest();
  let [a, b, c, d] = [0, 4, 8, 12].map((offset) => words.readUInt32LE(offset));
  function next() {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  }
  for (let i = 0; i < 16; i++) next();
  return {
    next,
    /** An integer in [min, max]. */
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    /** One element of `items`. */
    pick: (items) => items[Math.floor(next() * items.length)],
    /** A long-tail integer in [1, max]: small values are common, `max` is rare. */
    longTail: (max) => Math.min(max, Math.max(1, Math.ceil(max ** next()))),
    /** `items` in a random order (a new array). */
    shuffle(items) {
      const out = [...items];
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
    fork: (name) => randomOf(`${seed}/${name}`),
  };
}

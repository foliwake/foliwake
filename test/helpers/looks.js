// Whether two screenshots look the same. Chrome puts the layers of a page together with other roundings from one time
// to the next: two screenshots of a page on which nothing moved can differ by one of the 255 steps of a colour, over
// whole tiles of it. Nobody sees that, and it says nothing of what the page shows, so bytes are not compared.
import sharp from 'sharp';

/** The most a colour of a pixel may differ, in steps of 255. One was measured; what moved differs by far more. */
const UNSEEN = 2;

const pixelsOf = (png) => sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

/** The largest difference of a colour between two screenshots; Infinity when they have other sizes. */
export async function mostApart(one, other) {
  const [a, b] = await Promise.all([pixelsOf(one), pixelsOf(other)]);
  if (a.info.width !== b.info.width || a.info.height !== b.info.height) return Infinity;
  return a.data.reduce((most, value, at) => Math.max(most, Math.abs(value - b.data[at])), 0);
}

export const looksSame = async (one, other) => (await mostApart(one, other)) <= UNSEEN;

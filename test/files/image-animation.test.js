// Whether an original is animated, read from its container alone (src/files/image-animation.ts): every form of
// animation is found, still images of each format are still, and a GIF cut anywhere is never taken for a still image.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { framesOf, gifFrames } from '../../dist/files/image-animation.js';
import { animated, animatedForms, solid } from './originals-helpers.js';

test('each animated form is animated by its container', async () => {
  for (const [name, [bytes, ext]] of Object.entries(await animatedForms())) {
    assert.equal(framesOf(`.${ext}`, bytes), 'animated', name);
  }
});

test('a still image of each format is still', async () => {
  const stills = {
    png: await solid(16, 9).png().toBuffer(),
    webp: await solid(16, 9).webp().toBuffer(),
    gif: await solid(16, 9).gif().toBuffer(),
    avif: await solid(16, 9).avif().toBuffer(),
    jpg: await solid(16, 9).jpeg().toBuffer(),
  };
  for (const [ext, bytes] of Object.entries(stills)) assert.equal(framesOf(`.${ext}`, bytes), 'still', ext);
});

test('a GIF cut at any byte is animated or damaged, never still', async () => {
  const gif = await animated('gif', 12, 10, ['#ff0000', '#00ff00', '#0000ff']);
  for (let length = 0; length < gif.length; length++) {
    assert.notEqual(gifFrames(gif.subarray(0, length)), 'still', `cut to ${length} of ${gif.length} bytes`);
  }
  const still = await solid(12, 10).gif().toBuffer();
  for (let length = 0; length < still.length; length++) {
    assert.equal(gifFrames(still.subarray(0, length)), 'damaged', `a still GIF cut to ${length} bytes`);
  }
});

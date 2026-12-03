// The process-wide bound on sharp work (src/media/limiter.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PIXEL_BUDGET, withPixelBudget } from '../../dist/media/limiter.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function observe(weights) {
  let running = 0;
  let pixels = 0;
  let maxRunning = 0;
  let maxPixels = 0;
  const started = [];
  await Promise.all(
    weights.map((weight, index) =>
      withPixelBudget(weight, async () => {
        started.push(index);
        running++;
        pixels += Math.min(weight, PIXEL_BUDGET);
        maxRunning = Math.max(maxRunning, running);
        maxPixels = Math.max(maxPixels, pixels);
        await tick();
        running--;
        pixels -= Math.min(weight, PIXEL_BUDGET);
      }),
    ),
  );
  return { maxRunning, maxPixels, started };
}

test('small images run a few at once, never more than four', async () => {
  const { maxRunning, started } = await observe(Array(12).fill(1_000_000));
  assert.ok(maxRunning >= 1 && maxRunning <= 4, `ran ${maxRunning} at once`);
  assert.deepEqual(started, [...started].sort((a, b) => a - b), 'first come, first served');
});

test('decoded pixels in flight never exceed the budget; an oversized image runs alone', async () => {
  const half = PIXEL_BUDGET / 2;
  const { maxPixels, started } = await observe([half, half, half, PIXEL_BUDGET * 3, 1000, half]);
  assert.ok(maxPixels <= PIXEL_BUDGET, `peak ${maxPixels}`);
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
  const alone = await observe([PIXEL_BUDGET * 3, PIXEL_BUDGET * 3]);
  assert.equal(alone.maxRunning, 1);
});

test('a failing task frees its slot', async () => {
  await assert.rejects(withPixelBudget(PIXEL_BUDGET, async () => Promise.reject(new Error('decode failed'))), /decode failed/);
  assert.equal(await withPixelBudget(PIXEL_BUDGET, async () => 'next'), 'next');
});

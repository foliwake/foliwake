// What the structured-content bench must show, at any scale: the test runs it on a small site by default and on the
// full one (10 000 pages) when asked; `collections-bench.mjs --assert` checks a full run the same way.
import assert from 'node:assert/strict';

/** Marking with a stored usage index stays under this, in milliseconds. */
export const WARM_MARKING_MS = 1_000;

/** Checks a bench result; throws an AssertionError naming the first claim that does not hold. */
export function assertBench({ changed, unshown, unrelated, sizes }) {
  assert.deepEqual(changed.marked, changed.expected, 'exactly the pages that show the row are marked');
  assert.deepEqual(changed.changed, changed.expected, 'the preview of the marked pages changes only them');
  assert.equal(changed.compared, changed.expected.length, 'only pages that use the row are compared');
  assert.deepEqual([changed.cold.origin, changed.warm.origin], ['built', 'stored']);
  const warm = changed.warm.markingMs;
  assert.ok(warm < WARM_MARKING_MS, `marking with a stored usage index: ${warm} ms`);
  for (const step of ['cold', 'warm'])
    assert.equal(changed.reads[step].pageObjects, 0, `${step} marking reads no page body`);

  assert.equal(unshown.marked, 0, 'a field no page shows marks nothing');
  assert.deepEqual(unshown.changed, [], 'and a full preview changes no entry');
  assert.deepEqual(unrelated.changed, [unrelated.page], 'an unrelated publication changes its page only');

  assert.equal(sizes.capUses, 2_000);
  assert.ok(sizes.capUsesRecordBytes <= 524_288, `uses record: ${sizes.capUsesRecordBytes} bytes`);
  assert.equal(sizes.namesCollections, 50);
  assert.ok(sizes.namesBindingBytes <= 8_192, `binding: ${sizes.namesBindingBytes} bytes`);
  assert.ok(sizes.previewRecordBytes < sizes.gateBytes, `preview record: ${sizes.previewRecordBytes} bytes`);
  assert.ok(sizes.liveRecordBytes < sizes.gateBytes, `live record: ${sizes.liveRecordBytes} bytes`);
}

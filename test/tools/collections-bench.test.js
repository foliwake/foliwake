// The structured-content bench (tools/perf/collections-bench.mjs), end to end at the limits of one collection
// (5 000 entities), of a site (50 collections), of a page (2 000 uses) and of a binding (50 collections under
// 32-character names), with fewer pages than the full run (10 000; see the guide's limits). One changed row marks
// exactly the pages that show it, in under a second with a warm usage index; a field no page shows marks nothing and
// changes no entry; an unrelated publication changes only its page; the records stay within their limits.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { runCollectionsBench } from '../../tools/perf/collections-bench/run.mjs';

const T = { timeout: 600_000 };

test('the bench: one changed row, marking, preview and publication of the marked pages, at the limits', T, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-collections-bench-test-'));
  try {
    const result = await runCollectionsBench(dir, { pages: 60, entities: 5_000, places: 100 });
    const { changed, unshown, unrelated, sizes } = result;
    assert.deepEqual(changed.marked, changed.expected, 'exactly the pages that show the row');
    assert.deepEqual(changed.changed, changed.expected, 'the preview of the marked pages changes only them');
    assert.equal(changed.compared, changed.expected.length, 'only pages that use the row are compared');
    assert.equal(changed.cold.origin, 'built');
    assert.equal(changed.warm.origin, 'stored');
    assert.ok(changed.warm.markingMs < 1_000, `marking with a warm usage index: ${changed.warm.markingMs} ms`);

    assert.equal(unshown.marked, 0, 'a field no page shows marks nothing');
    assert.deepEqual(unshown.changed, [], 'and a full preview changes no entry');
    assert.deepEqual(unrelated.changed, [unrelated.page], 'an unrelated publication changes its page only');

    assert.equal(sizes.capUses, 2_000);
    assert.ok(sizes.capUsesRecordBytes <= 524_288, `uses record: ${sizes.capUsesRecordBytes} bytes`);
    assert.equal(sizes.namesCollections, 50);
    assert.ok(sizes.namesBindingBytes <= 8_192, `binding: ${sizes.namesBindingBytes} bytes`);
    assert.ok(sizes.previewRecordBytes < sizes.gateBytes && sizes.liveRecordBytes < sizes.gateBytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The structured-content bench (tools/perf/collections-bench.mjs), end to end at the limits of one collection
// (5 000 entities), of a site (50 collections), of a page (2 000 uses) and of a binding (50 collections under
// 32-character names). By default with 60 pages; with FOLIWAKE_COLLECTIONS_BENCH_FULL=1, with 10 000 (several
// minutes). One changed row marks exactly the pages that show it, in under a second with a stored usage index and
// without reading a page body; a field no page shows marks nothing and changes no entry digest; an unrelated
// publication changes only its page; the records stay within their limits.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { assertBench } from '../../tools/perf/collections-bench/assert.mjs';
import { runCollectionsBench } from '../../tools/perf/collections-bench/run.mjs';

const FULL = process.env.FOLIWAKE_COLLECTIONS_BENCH_FULL === '1';
const PAGES = FULL ? 10_000 : 60;
const T = { timeout: FULL ? 3_600_000 : 600_000 };

test(`the bench at the limits, ${PAGES} pages: marking, preview and publication of the marked pages`, T, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-collections-bench-test-'));
  try {
    const result = await runCollectionsBench(dir, { pages: PAGES, entities: 5_000, places: 100 });
    assertBench(result);
    assert.equal(result.shape.pages, PAGES);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

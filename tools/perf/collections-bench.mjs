#!/usr/bin/env node
// The structured-content bench: one site at the limits of collections (5 000 entities, 50 collections, a page with
// 2 000 uses, a page bound to all 50), with as many pages as asked, run end to end through the engine on a local
// folder store. Prints one JSON result: step times in milliseconds, record sizes against the release gate, and what
// was marked and changed. MEASUREMENT ONLY: it works in its own temporary folder and removes it.
//
//   node tools/perf/collections-bench.mjs [--pages 10000] [--entities 5000] [--places 100] [--keep] [--assert]
//
// --assert checks the result as the bench test does (collections-bench/assert.mjs) and exits 1 when a claim fails.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { assertBench } from './collections-bench/assert.mjs';
import { runCollectionsBench } from './collections-bench/run.mjs';

const { values } = parseArgs({
  options: {
    pages: { type: 'string', default: '10000' },
    entities: { type: 'string', default: '5000' },
    places: { type: 'string', default: '100' },
    keep: { type: 'boolean', default: false },
    assert: { type: 'boolean', default: false },
  },
});

const shape = { pages: Number(values.pages), entities: Number(values.entities), places: Number(values.places) };
const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-collections-bench-'));
try {
  const result = await runCollectionsBench(dir, shape);
  console.log(JSON.stringify(result, null, 2));
  if (values.assert) assertBench(result);
} finally {
  if (!values.keep) await rm(dir, { recursive: true, force: true });
}

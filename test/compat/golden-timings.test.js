// R3 P1 (plan D4): the store and record code now counts through the package's instrumentation sink,
// registered by src/observability/timings.ts. Timing reports of the golden sequence must be the same as on
// 15d6abd: the same phases (paths and counts) and the same counters attributed to the same phases.
// Durations are not compared. Baseline: test/fixtures/golden/timing-counters-15d6abd.json, generated
// with the 15d6abd engine (FOLIWAKE_UPDATE_GOLDENS=1 FOLIWAKE_GOLDEN_ENGINE=<built 15d6abd checkout>).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { GOLDEN_DIR, runGoldenSequence } from './golden-sequence.js';

const BASELINE = path.join(GOLDEN_DIR, 'timing-counters-15d6abd.json');

test('timing reports of the golden sequence: same phases, counts and counters as 15d6abd', async () => {
  const engineRoot = process.env.FOLIWAKE_GOLDEN_ENGINE ? path.resolve(process.env.FOLIWAKE_GOLDEN_ENGINE) : undefined;
  const run = await runGoldenSequence({ timings: true, ...(engineRoot ? { engineRoot } : {}) });
  try {
    if (process.env.FOLIWAKE_UPDATE_GOLDENS === '1') await writeFile(BASELINE, `${JSON.stringify({ reports: run.timings }, null, 1)}\n`);
    const baseline = JSON.parse(await readFile(BASELINE, 'utf8'));
    assert.ok(run.timings.some((r) => Object.keys(r.totals).some((k) => k.startsWith('upload.'))), 'sanity: package counters (putImmutable) are recorded');
    assert.deepEqual(run.timings.map((r) => r.step), baseline.reports.map((r) => r.step));
    for (const [i, report] of run.timings.entries()) assert.deepEqual(report, baseline.reports[i], report.step);
  } finally {
    await run.cleanup();
  }
});

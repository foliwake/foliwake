// Opt-in, time-boxed fuzz campaign (GA-6, evaluation §5.2: >= 1 h per
// platform before acceptance). Skipped unless FOLIWAKE_FUZZ_MINUTES is set:
//   FOLIWAKE_FUZZ_MINUTES=60 FOLIWAKE_FUZZ_SEED=1 node --test test/fuzz/tar-fuzz.test.js
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fuzz } from './tar-fuzz.js';

const minutes = Number(process.env.FOLIWAKE_FUZZ_MINUTES ?? 0);

test('fuzz campaign (opt-in)', { skip: minutes > 0 ? false : 'set FOLIWAKE_FUZZ_MINUTES to run the time-boxed campaign', timeout: (minutes + 5) * 60_000 }, async () => {
  const seed = Number(process.env.FOLIWAKE_FUZZ_SEED ?? Date.now() % 1e9);
  const stats = await fuzz({ seed, iterations: Number.MAX_SAFE_INTEGER, deadline: Date.now() + minutes * 60_000 });
  console.log(`# tar fuzz campaign seed=${seed}: ${JSON.stringify({ ...stats, oracle: { ...stats.oracle, differences: stats.oracle.differences.slice(0, 20) } })}`);
  assert.deepEqual(stats.oracle.differences, []);
});

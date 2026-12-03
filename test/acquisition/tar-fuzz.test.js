// The structured parser fuzzer in the default suite (GA-6, evaluation §5.2):
// 2,000 seeded inputs, every §5.5 property checked on each, accepted inputs
// compared with the Python tarfile oracle (test-only subprocess) when
// python3 is available. A failure prints the seed and the input.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fuzz, oracleAvailable } from '../fuzz/tar-fuzz.js';

test('fuzz: 2,000 mutated archives keep every parser property; accepted ones equal the oracle', async () => {
  const stats = await fuzz({ seed: 20261020, iterations: 2000 });
  assert.equal(stats.inputs, 2000);
  assert.ok((stats.outcomes.ok ?? 0) > 50, `some inputs are accepted: ${JSON.stringify(stats.outcomes)}`);
  assert.ok((stats.outcomes.SOURCE_INVALID_OUTPUT ?? 0) > 500, JSON.stringify(stats.outcomes));
  assert.ok(stats.cancelled > 100);
  if (oracleAvailable()) {
    assert.ok(stats.oracle.compared > 50, JSON.stringify(stats.oracle));
    assert.deepEqual(stats.oracle.differences, [], 'every difference from the oracle must be triaged into the intended-strictness table');
  }
  console.log(`# tar fuzz: ${JSON.stringify({ ...stats, oracle: { ...stats.oracle, differences: stats.oracle.differences.length } })}`);
});

// R3 P4 (plan §4 P4): every example of the storage library runs from the checkout, against a fresh
// temporary root, and prints what its comments promise. The opt-in pack test (pack.test.js) runs
// them again from the installed package.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { EXPECTED_OUTPUT, assertOutput, runExample } from '../helpers/package-examples.js';
import { PROJECT_ROOT } from '../integration/helpers.js';

const EXAMPLES = path.join(PROJECT_ROOT, 'packages/versioned-repository/examples');

test('every example has expected output listed', () => {
  assert.deepEqual(readdirSync(EXAMPLES).filter((f) => f.endsWith('.mjs')).sort(), Object.keys(EXPECTED_OUTPUT).sort());
});

for (const name of Object.keys(EXPECTED_OUTPUT)) {
  test(`example ${name} runs from the checkout`, async () => {
    assertOutput(name, await runExample(path.join(EXAMPLES, name), path.dirname(EXAMPLES)));
  });
}

// Conformance kit negative cases (formerly part of a test file whose other
// cases covered the removed Git transport): the kit must FAIL wrong plugin variants.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);

describe('conformance kit: wrong plugins fail the media and unavailable cases (R6-c, R6-d)', () => {
  const kit = async (variant) => {
    const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'conformance', 'negative-kit.mjs');
    // NODE_TEST_CONTEXT would make the nested runner report to this one instead of printing TAP
    const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
    const { stdout } = await run(process.execPath, ['--test', '--test-reporter=tap', script], { env: { ...env, KIT_NEGATIVE: variant }, maxBuffer: 16 << 20 }).catch((error) => error);
    return stdout;
  };
  test('an unavailable upstream answered as empty: "unavailable" fails, "empty" still passes', { timeout: 120_000 }, async () => {
    const out = await kit('down');
    assert.match(out, /\n\s*not ok \d+ - unavailable: never selects/);
    assert.match(out, /\n\s*ok \d+ - empty: a complete empty answer is selected/);
    assert.match(out, /\n\s*ok \d+ - partial media failure/);
  });
  test('a broken image dropped silently: "partial media failure" fails', { timeout: 120_000 }, async () => {
    const out = await kit('media');
    assert.match(out, /\n\s*not ok \d+ - partial media failure/);
    assert.match(out, /\n\s*ok \d+ - unavailable: never selects/);
  });
});

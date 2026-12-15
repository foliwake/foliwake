// The eligibility field's two declarations are the same type (packages/eligibility/test/field-type.ts): exact
// equality in both directions, and refusals of a value with both members, with neither, or with another one.
// The check is the compiler's, so this test runs it on that project.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TSC = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const PROJECT = path.join(ROOT, 'packages/eligibility/test/tsconfig.json');

test('EligibilityField equals the record field exactly, and both refuse the shapes the format forbids', async () => {
  const run = promisify(execFile)(process.execPath, [TSC, '-p', PROJECT], { cwd: ROOT, timeout: 120_000 });
  const { stdout } = await run.catch((error) => assert.fail(`the type test does not compile:\n${error.stdout}`));
  assert.equal(stdout, '');
});

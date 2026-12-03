// The probe coalescer (src/core/sources/probe-coalesce.ts): one run of the same request at a time,
// a good answer reused for 25 s, a refusal or a failure never reused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { probeCoalescer } from '../../dist/core/sources/probe-coalesce.js';

test('the same request in flight runs once; a good answer is reused for 25 s, then asked again', async () => {
  let clock = 0;
  let runs = 0;
  const coalesce = probeCoalescer(
    (answer) => answer.ok,
    () => clock,
  );
  const run = async () => ({ ok: true, run: ++runs });
  const [a, b] = await Promise.all([coalesce({ site: 'a' }, run), coalesce({ site: 'a' }, run)]);
  assert.deepEqual([a.run, b.run], [1, 1]);
  clock = 20_000;
  assert.equal((await coalesce({ site: 'a' }, run)).run, 1);
  assert.equal((await coalesce({ site: 'b' }, run)).run, 2, 'another request is its own');
  clock = 50_000;
  assert.equal((await coalesce({ site: 'a' }, run)).run, 3);
});

test('a refusal and a failure are not reused: «Check again» asks the upstream again', async () => {
  let runs = 0;
  const coalesce = probeCoalescer(
    (answer) => answer.ok,
    () => 0,
  );
  assert.equal((await coalesce({ site: 'a' }, async () => ({ ok: false, run: ++runs }))).run, 1);
  assert.equal((await coalesce({ site: 'a' }, async () => ({ ok: false, run: ++runs }))).run, 2);
  await assert.rejects(coalesce({ site: 'c' }, async () => Promise.reject(new Error('boom'))));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await coalesce({ site: 'c' }, async () => ({ ok: true, run: ++runs }))).run, 3);
});

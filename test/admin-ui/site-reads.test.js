// Which answer about the open site counts when several are on their way (admin-ui/src/site-reads.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { siteReads } = await importSource('site-reads.ts');

test('only the read that was started last counts, in whatever order they are answered', () => {
  const start = siteReads();
  const first = start();
  assert.equal(first(), true);
  const second = start();
  assert.deepEqual([first(), second()], [false, true]);
  assert.equal(first(), false, 'also after the second one was answered');
});

test('two dashboards do not count together', () => {
  const [one, other] = [siteReads(), siteReads()];
  const read = one();
  other();
  assert.equal(read(), true);
});

// Which answer about the open site counts when several are on their way (admin-ui/src/site-reads.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { siteReads } = await importSource('site-reads.ts');

test('only the read that was started last counts, in whatever order they are answered', () => {
  const start = siteReads(() => 'a');
  const first = start('a');
  assert.equal(first(), true);
  const second = start('a');
  assert.deepEqual([first(), second()], [false, true]);
  assert.equal(first(), false, 'also after the second one was answered');
});

test('two dashboards do not count together', () => {
  const [one, other] = [siteReads(() => 'a'), siteReads(() => 'a')];
  const read = one('a');
  other('a');
  assert.equal(read(), true);
});

test('a read for a site that is not open starts nothing and outdates nothing', () => {
  let open = 'a';
  const start = siteReads(() => open);
  const ofA = start('a');
  open = 'b';
  assert.equal(ofA(), false, 'its site was left');
  const ofB = start('b');
  assert.equal(start('a'), null);
  assert.equal(ofB(), true, 'the open site is still waited for');
  open = null;
  assert.equal(start('b'), null);
  assert.equal(typeof start(null), 'function');
});

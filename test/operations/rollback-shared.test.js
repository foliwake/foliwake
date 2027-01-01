// The shared parts of a rollback: a page used as every page's header or footer (on either side) is
// marked with its slot, and the count of pages live after it leaves the fragments out.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import '../isolate-ledger.js';
import { ordinaryPages, sharedSlot } from '../../dist/operations/rollback-shared.js';

const page = (fields) => ({ metadata: { fields } });
const live = {
  chrome: { header: '/nav' },
  entries: { '/': page({}), '/nav': page({}), '/guide': page({ footer: '/bottom' }), '/bottom': page({}) },
};
const target = { chrome: null, entries: { '/': page({}), '/nav': page({}) } };

describe('rollback shared parts', () => {
  test('a header or footer on either side is marked with its slot', () => {
    assert.equal(sharedSlot([live, target], ['/nav']), 'header');
    assert.equal(sharedSlot([live, target], ['/bottom']), 'footer', 'a page override names it');
    assert.equal(sharedSlot([target, live], ['/nav']), 'header', 'the side with chrome decides');
    assert.equal(sharedSlot([live, target], ['/guide']), null);
    assert.equal(sharedSlot([live], ['/moved', '/nav']), 'header', 'any of its addresses');
  });

  test('the pages of their own: fragments are not counted', () => {
    assert.equal(ordinaryPages(live).length, 2);
    assert.equal(ordinaryPages(target).length, 2, 'without chrome every page is a page');
  });
});

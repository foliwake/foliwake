// The words of the dashboard about the sitemap (admin-ui/src/screens/code/sitemap-texts.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { noSitemapText } = await importSource('screens/code/sitemap-texts.ts');

test('every reason for no sitemap has words, and one that is not known yet is shown', () => {
  for (const none of ['no-address', 'closed', 'no-pages', 'off', 'address-changed']) {
    assert.match(noSitemapText(none), /^[a-z].*\.$/, none);
  }
  assert.equal(noSitemapText('something-new'), 'something-new');
});

// The server cleans the code checkouts of its sites by itself (src/admin/checkout-cleaning.ts): which
// ones, and when not.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { startCheckoutCleaning } from '../../dist/admin/checkout-cleaning.js';
import { withCheckout } from '../../dist/core/code/checkout.js';

const DAY_MS = 24 * 60 * 60 * 1000;
let dir;
before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-checkout-cleaning-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

function siteWith(id, packs, repository = 'https://github.com/acme/site') {
  const codeRoot = path.join(dir, id, 'frontend');
  const folder = path.join(codeRoot, '.git', 'objects', 'pack');
  mkdirSync(folder, { recursive: true });
  for (let i = 0; i < packs; i++) writeFileSync(path.join(folder, `pack-${i}.pack`), 'x');
  return { id, codeRoot, stateDir: path.join(dir, id, 'state'), repository };
}

/** A cleaning of `sites` with a stand-in for Git; what it cleaned and said. */
function cleaningOf(sites, clean = async () => ({ bytesBefore: 482e6, bytesAfter: 64e6 })) {
  const seen = { cleaned: [], said: [], time: 0 };
  const cleaning = startCheckoutCleaning({
    sites: async () => sites,
    log: (text) => seen.said.push(text),
    now: () => seen.time,
    clean: (codeRoot, options) => {
      seen.cleaned.push(codeRoot);
      return clean(codeRoot, options);
    },
  });
  return { cleaning, seen };
}

test('a checkout with many packs is cleaned and the log says what it gave; the others are left alone', async () => {
  const large = siteWith('large', 6);
  const missing = { ...large, id: 'missing', codeRoot: path.join(dir, 'nowhere') };
  const { cleaning, seen } = cleaningOf([siteWith('small', 5), siteWith('local', 9, null), missing, large]);
  await cleaning.runOnce();
  await cleaning.stop();
  assert.deepEqual(seen.cleaned, [large.codeRoot]);
  assert.deepEqual(seen.said, ['[code] site large: its Git checkout was cleaned, 482 MB to 64 MB']);
});

test('a checkout in use is not touched and not waited for; the next pass cleans it', async () => {
  const site = siteWith('busy', 6);
  const { cleaning, seen } = cleaningOf([site]);
  await withCheckout(site.stateDir, () => cleaning.runOnce());
  assert.deepEqual(seen, { cleaned: [], said: [], time: 0 });
  await cleaning.runOnce();
  await cleaning.stop();
  assert.deepEqual(seen.cleaned, [site.codeRoot]);
});

test('a release that comes during a cleaning waits for its end', async () => {
  const site = siteWith('meanwhile', 6);
  const order = [];
  let release;
  const { cleaning } = cleaningOf([site], async () => {
    release = withCheckout(site.stateDir, async () => order.push('release'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    order.push('cleaned');
    return { bytesBefore: 1, bytesAfter: 1 };
  });
  await cleaning.runOnce();
  await release;
  await cleaning.stop();
  assert.deepEqual(order, ['cleaned', 'release']);
});

test('a cleaning that fails is said once and tried again after a day; the other sites are cleaned', async () => {
  const [bad, good] = [siteWith('bad', 6), siteWith('good', 6)];
  const { cleaning, seen } = cleaningOf([bad, good], async (codeRoot) => {
    if (codeRoot === bad.codeRoot) throw new Error('no space left');
    return { bytesBefore: 2e6, bytesAfter: 1e6 };
  });
  await cleaning.runOnce();
  assert.match(seen.said[0], /site bad: .* could not be cleaned \(again in a day\): no space left/);
  await cleaning.runOnce();
  assert.deepEqual(seen.cleaned, [bad.codeRoot, good.codeRoot, good.codeRoot]);
  seen.time = DAY_MS;
  await cleaning.runOnce();
  await cleaning.stop();
  assert.equal(seen.cleaned.filter((codeRoot) => codeRoot === bad.codeRoot).length, 2);
});

test('the end of the server stops a cleaning, without a complaint', async () => {
  const { cleaning, seen } = cleaningOf(
    [siteWith('ending', 6)],
    (_, { signal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')))),
  );
  const pass = cleaning.runOnce();
  while (seen.cleaned.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await cleaning.stop();
  await pass;
  assert.deepEqual(seen.said, []);
});

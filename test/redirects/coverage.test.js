import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAccessConfig } from '@foliwake/release-formats/access';
import { visibility } from '../../dist/core/redirects/access.js';
import { coverageFor } from '../../dist/core/redirects/coverage.js';

const facts = { chrome: null, access: null };

function shared(count, tail = '') {
  const rules = new Map();
  for (let i = 0; i < count; i++) {
    const source = '/old-' + i + '/*' + tail;
    rules.set(source, { source, destination: '/blog/*', status: 301 });
  }
  return rules;
}

function pages(count) {
  const entries = {};
  for (let i = 0; i < count; i++) entries['/blog/page-' + i] = { page_id: 'p' + i };
  return entries;
}

for (const tail of ['', '.html']) {
  test('one page pass and bounded lookups for 1,000 shared destinations with *' + tail, async (t) => {
    const rules = shared(1000, tail);
    let lookups = 0;
    for (const method of ['get', 'has']) {
      const original = rules[method].bind(rules);
      rules[method] = (key) => {
        if (++lookups > 300_000) assert.fail('Too many rule lookups');
        return original(key);
      };
    }
    let passes = 0;
    const entries = new Proxy(pages(20_000), {
      ownKeys(target) {
        passes++;
        return Reflect.ownKeys(target);
      },
    });
    const read = () => coverageFor(visibility([facts]), { words: [] })(rules, entries, facts, 'shared');
    const inspected = await read();
    assert.equal(passes, 1);
    const first = lookups;
    assert.equal(inspected.size, 1000);
    for (const { coverage } of inspected.values()) {
      assert.equal(coverage.examples.length, 5);
      assert.equal(coverage.pages, tail ? 32 : 20_000);
      assert.equal(coverage.pagesAtLeast, tail ? true : undefined);
      assert.equal(coverage.candidatesChecked, tail ? 32 : undefined);
    }
    const next = await read();
    assert.equal(passes, 1);
    assert.ok(lookups - first <= rules.size);
    assert.deepEqual(next, inspected);
    t.diagnostic(first + ' rule lookups on the first request');
  });
}

test('coverage follows the page set, exceptions, shell, both access policies and private fields', async () => {
  const rules = shared(1);
  const entries = pages(3);
  const source = '/old-0/*';
  const { config } = parseAccessConfig(Buffer.from('version: 1\nallow: ["/**"]\ndeny: ["/old-0/page-0"]\n'));
  const restricted = { access: { digest: 'restricted', config } };
  async function count(content, chrome = null, policies = [facts], words = []) {
    const inspect = coverageFor(visibility(policies), { words });
    const result = await inspect(rules, entries, { ...facts, chrome }, content);
    return result.get(source).coverage;
  }
  assert.equal((await count('three')).pages, 3);
  assert.equal((await count('three', { header: '/blog/page-1' })).pages, 2);
  assert.equal((await count('three', null, [facts, restricted])).pages, 2);
  assert.doesNotMatch(JSON.stringify(await count('three', null, [facts], ['page-0'])), /page-0/);
  rules.suppressed = new Set(['/old-0/page-1/']);
  assert.equal((await count('three')).pages, 2);
  entries['/old-0/page-2'] = { page_id: 'stay' };
  assert.equal((await count('four')).pages, 1);
  rules.set('/old-0/page-0', { source: '/old-0/page-0', destination: null, status: 410 });
  assert.equal((await count('four')).pages, 0);
});

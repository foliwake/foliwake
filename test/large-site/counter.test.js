// The counter of the large-site tests (tools/large-site/work.mjs) and the rule they judge by (counts.js), against
// work whose growth is known: what searches the site for each page must fail, what walks it once must pass.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { workCounter } from '../../tools/large-site/work.mjs';
import { LARGE, SMALL, assertLinear } from './counts.js';

const { measure } = workCounter({});

const pagesOf = (count) => Array.from({ length: count }, (_, n) => ({ id: `page-${n}` }));

const visitsOf = async (run) => (await measure(run)).work.visited;

async function visitsAtBothSizes(work) {
  const at = (count) => {
    const pages = pagesOf(count);
    return visitsOf(() => work(pages));
  };
  return [{ visited: await at(SMALL) }, { visited: await at(LARGE) }];
}

const QUADRATIC = {
  'for...of over an array': (pages) => {
    for (const { id } of pages) for (const page of pages) if (page.id === id) break;
  },
  'for...of over a Map': (pages) => {
    const byId = new Map(pages.map((page) => [page.id, page]));
    for (const { id } of pages) for (const [key] of byId) if (key === id) break;
  },
  'for...of over a Set': (pages) => {
    const ids = new Set(pages.map(({ id }) => id));
    for (const { id } of pages) for (const other of ids) if (other === id) break;
  },
  find: (pages) => pages.map(({ id }) => pages.find((page) => page.id === id)),
  findLast: (pages) => pages.map(({ id }) => pages.findLast((page) => page.id === id)),
  some: (pages) => pages.map(({ id }) => pages.some((page) => page.id === id)),
  includes: (pages) => pages.map((page) => pages.includes(page)),
  indexOf: (pages) => pages.map((page) => pages.indexOf(page)),
  'indexOf from a later page': (pages) => pages.map((page, n) => pages.indexOf('none', n)),
  'indexOf from the end': (pages) => pages.map((page, n) => pages.indexOf('none', -n)),
  'includes from a later page': (pages) => pages.map((page, n) => pages.includes(pages[0], n + 1)),
  lastIndexOf: (pages) => pages.map((page) => pages.lastIndexOf(page)),
  'lastIndexOf from an earlier page': (pages) => pages.map((page, n) => pages.lastIndexOf('none', n)),
  filter: (pages) => pages.map(({ id }) => pages.filter((page) => page.id === id)),
  'Object.entries': (pages) => {
    const entries = Object.fromEntries(pages.map((page) => [page.id, page]));
    return pages.map(({ id }) => Object.entries(entries).find(([key]) => key === id));
  },
  'Map.forEach': (pages) => {
    const byId = new Map(pages.map((page) => [page.id, page]));
    pages.forEach(() => byId.forEach(() => {}));
  },
  'a spread for each page': (pages) => pages.map(() => [...pages]),
  'a search in every tenth page alone': (pages) => {
    const share = pages.filter((page, n) => n % 10 === 0);
    share.forEach((page) => share.includes(page));
  },
};

const LINEAR = {
  'a search that ends at the first member': (pages) => pages.map(() => pages.find(() => true)),
  'the same with some, every, includes and indexOf': (pages) => {
    const [first] = pages;
    for (let n = 0; n < pages.length; n += 1) {
      pages.some(() => true);
      pages.every(() => false);
      pages.includes(first);
      pages.indexOf(first);
    }
  },
  'a search that begins where the page is': (pages) => {
    pages.forEach((page, n) => {
      pages.indexOf(page, n);
      pages.includes(page, n);
      pages.lastIndexOf(page, n);
    });
  },
  'a loop that ends early': (pages) => {
    for (let n = 0; n < pages.length; n += 1) for (const page of pages) if (page) break;
  },
  'a lookup in a Map': (pages) => {
    const byId = new Map(pages.map((page) => [page.id, page]));
    return pages.map(({ id }) => byId.get(id));
  },
  'several walks one after another': (pages) => {
    const ids = pages.map(({ id }) => id).filter((id) => id !== 'page-1');
    return new Set([...ids].sort());
  },
};

for (const [name, work] of Object.entries(QUADRATIC)) {
  test(`refused: ${name}`, async () => {
    const [small, large] = await visitsAtBothSizes(work);
    assert.throws(() => assertLinear(name, small, large, ['visited']), /grew faster than the site$/);
  });
}

for (const [name, work] of Object.entries(LINEAR)) {
  test(`accepted: ${name}`, async () => {
    const [small, large] = await visitsAtBothSizes(work);
    assertLinear(name, small, large, ['visited']);
  });
}

test('a count of nothing is no measurement', () => {
  const nothing = { visited: 0 };
  assert.throws(() => assertLinear('nothing', nothing, nothing, ['visited']), /nothing was counted$/);
});

test('a search counts what it compared, and a loop what it took', async () => {
  const pages = pagesOf(10);
  assert.equal(await visitsOf(() => pages.find(({ id }) => id === 'page-3')), 4);
  assert.equal(await visitsOf(() => pages.find(() => false)), 10);
  assert.equal(await visitsOf(() => pages.includes(pages[6])), 7);
  assert.equal(await visitsOf(() => pages.indexOf('none')), 10);
  const takeThree = () => {
    let taken = 0;
    for (const page of pages) if (page && (taken += 1) === 3) break;
  };
  assert.equal(await visitsOf(takeThree), 3);
});

test('a comparison with a value counts from its start position to what it found', async () => {
  const list = ['a', 'b', 'c', 'b', Number.NaN];
  const counted = [
    [5, () => list.indexOf('none')],
    [2, () => list.indexOf('b')],
    [2, () => list.indexOf('b', 2)],
    [2, () => list.indexOf('b', -3)],
    [5, () => list.indexOf('none', -9)],
    [1, () => list.indexOf('none', 4.7)],
    [0, () => list.indexOf('a', 5)],
    [5, () => list.indexOf(Number.NaN)],
    [2, () => list.includes('b', 2)],
    [4, () => list.includes('a', 1)],
    [5, () => list.includes(Number.NaN)],
    [0, () => list.includes('a', 9)],
    [2, () => list.lastIndexOf('b')],
    [2, () => list.lastIndexOf('b', 2)],
    [5, () => list.lastIndexOf('a')],
    [1, () => list.lastIndexOf('b', undefined)],
    [3, () => list.lastIndexOf('none', -3)],
    [0, () => list.lastIndexOf('a', -9)],
  ];
  for (const [visits, search] of counted) assert.equal(await visitsOf(search), visits, String(search));
});

test('replaced functions answer as before, and are put back', async () => {
  const { find } = Array.prototype;
  const next = Object.getPrototypeOf([][Symbol.iterator]()).next;
  const found = function (value) {
    return value === this.wanted;
  };
  const { result } = await measure(() => [
    [1, 2, 3].find(found, { wanted: 2 }),
    [1, 2, 3].findLastIndex((n) => n < 3),
    [...new Map([['a', 1]])],
    [Number.NaN].includes(Number.NaN),
    [1, 2, 1].indexOf(1, 1),
    [1, 2, 1].lastIndexOf(1, 1),
    [1, 2, 1].lastIndexOf(1),
  ]);
  assert.deepEqual(result, [2, 1, [['a', 1]], true, 2, 0, 2]);
  await assert.rejects(
    measure(() => [1].find('no function')),
    TypeError,
  );
  assert.equal(Array.prototype.find, find);
  assert.equal(Object.getPrototypeOf([][Symbol.iterator]()).next, next);
});

const TEN_BYTES = Buffer.from('0123456789');
const SHA256 = '84d89877f0d4041efb6bf91a16f0248f2fd573e6af05c19f96bedb9f882f7882';
const PNG = { contentType: 'image/png' };

test('the bytes of streams are counted as they pass, both ways, and those of a request made at once', async () => {
  const { store, measure: measured } = workCounter(createMemoryStore());
  const body = new Blob([TEN_BYTES]).stream();
  const upload = () => store.putStreamCreateOnly('media/a.png', body, { ...PNG, bytes: 10, sha256: SHA256 });
  const { result, work } = await measured(upload);
  assert.equal(result.status, 'created');
  assert.deepEqual([work.requests, work.bytesUp, work.bytesDown], [1, 10, 0]);
  const download = await measured(async () => {
    const { stream } = await store.getStream('media/a.png');
    return Buffer.from(await new Response(stream).arrayBuffer());
  });
  assert.deepEqual(download.result, TEN_BYTES);
  assert.deepEqual([download.work.requests, download.work.bytesUp, download.work.bytesDown], [1, 0, 10]);
  const atOnce = await measured(async () => {
    await store.putCreateOnly('b', TEN_BYTES, 'text/plain');
    await store.get('b');
    await store.head('b');
  });
  assert.deepEqual([atOnce.work.requests, atOnce.work.bytesUp, atOnce.work.bytesDown], [3, 10, 10]);
});

test('the counted store has the abilities of the store it counts for, no others', () => {
  const { store } = workCounter({ get: async () => ({ status: 'missing' }) });
  assert.equal(typeof store.get, 'function');
  assert.equal(store.getStream, undefined);
  assert.equal(store.getIfNoneMatch, undefined);
});

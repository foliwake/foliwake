// The Worker's edge cache, in Node: `cloudflare:workers` and the runtime's caches stood in for.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

const STAND_IN = 'export const waitUntil = (promise) => { globalThis.backgroundWork.push(promise); };';
const RESOLVER = `export function resolve(specifier, context, next) {
  if (specifier !== 'cloudflare:workers') return next(specifier, context);
  return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(STAND_IN)}), shortCircuit: true };
}`;
register(`data:text/javascript,${encodeURIComponent(RESOLVER)}`);

globalThis.backgroundWork = [];
const stored = new Map();
globalThis.caches = {
  async open() {
    return {
      async put(url, response) {
        stored.set(url, { headers: response.headers, body: Buffer.from(await response.arrayBuffer()) });
      },
      async match() {
        return undefined;
      },
      async delete(url) {
        stored.delete(url);
      },
    };
  },
};

const { createEdgeCache } = await import('../../packages/worker-origin/src/edge-cache.js');

const MEBIBYTE = 1024 * 1024;

function entryOfSize(size) {
  return { status: 200, headers: { 'Content-Length': size }, freshUntil: null, closed: false, tags: [] };
}

async function backgroundFinished() {
  await Promise.all(globalThis.backgroundWork.splice(0));
}

function quietErrors(t) {
  t.mock.method(console, 'error', () => {});
}

test('a checked copy is stored', async () => {
  stored.clear();
  createEdgeCache('c.test').putFromStream('good', entryOfSize(4), async () => Buffer.from('good'));
  await backgroundFinished();
  const [[url, entry]] = stored;
  assert.match(url, /good$/);
  assert.equal(entry.body.toString(), 'good');
});

test('a copy that failed its check is not stored, and the failure frees its place', async (t) => {
  quietErrors(t);
  stored.clear();
  const cache = createEdgeCache('c.test');
  cache.putFromStream('bad', entryOfSize(4), async () => {
    throw new Error('failed its check');
  });
  await backgroundFinished();
  assert.equal(stored.size, 0);
  cache.putFromStream('bad', entryOfSize(4), async () => Buffer.from('good'));
  await backgroundFinished();
  assert.equal(stored.size, 1);
});

test('a file over the memory for copies is never read for the cache', async () => {
  stored.clear();
  let reads = 0;
  createEdgeCache('c.test').putFromStream('large', entryOfSize(16 * MEBIBYTE + 1), async () => {
    reads += 1;
    return Buffer.alloc(0);
  });
  await backgroundFinished();
  assert.equal(reads, 0);
  assert.equal(stored.size, 0);
});

test('copies at once share the memory for copies: one that does not fit is skipped, then fits', async () => {
  stored.clear();
  const cache = createEdgeCache('c.test');
  let finishFirst;
  const first = new Promise((resolve) => {
    finishFirst = resolve;
  });
  cache.putFromStream('first', entryOfSize(10 * MEBIBYTE), () => first);
  let secondReads = 0;
  const readSecond = async () => {
    secondReads += 1;
    return Buffer.from('second');
  };
  cache.putFromStream('second', entryOfSize(7 * MEBIBYTE), readSecond);
  assert.equal(secondReads, 0, 'does not fit while the first is held');
  finishFirst(Buffer.from('first'));
  await backgroundFinished();
  cache.putFromStream('second', entryOfSize(7 * MEBIBYTE), readSecond);
  await backgroundFinished();
  assert.equal(secondReads, 1);
});

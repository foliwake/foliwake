import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { CoreClient } = await importSource('api/core.ts');

test('a cancelled list rejects when the headers arrived before cancellation', async (t) => {
  const control = new AbortController();
  const reading = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    const body = new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"result":'));
        signal.addEventListener('abort', () => stream.error(signal.reason));
      },
      pull() {
        reading.resolve();
      },
    });
    return new Response(body);
  });
  const request = new CoreClient({}).redirectsList('paper', { channel: 'preview' }, control.signal);
  await reading.promise;
  control.abort();
  await assert.rejects(request, { name: 'AbortError' });
});

test('a broken success is a failure for queries and mutations across screens', async (t) => {
  const core = new CoreClient({});
  let body;
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  for (body of ['{', 'null', '{}', '{"result":{}}', '{"result":{"data":null}}']) {
    await assert.rejects(core.me(), { status: 200, code: 'INVALID_RESPONSE' });
    await assert.rejects(core.redirectsList('paper', { channel: 'live' }), { code: 'INVALID_RESPONSE' });
    await assert.rejects(core.previewToken('paper'), { code: 'INVALID_RESPONSE' });
  }
  body = '<html>';
  await assert.rejects(core.revokeKey('key'), { code: 'INVALID_RESPONSE' });
});

test('only the three void mutations accept a result without data', async (t) => {
  const core = new CoreClient({});
  const result = {};
  t.mock.method(globalThis, 'fetch', async () => Response.json({ result }));
  await core.removeMember('org', 'account', { role: 'author', sites: null, live: false });
  await core.revokeInvitation('org', 'invitation');
  await core.revokeKey('key');
  result.data = null;
  await core.revokeKey('key');
  result.data = [];
  assert.deepEqual(await core.keys(), []);
});

test('non-JSON refusals keep the HTTP status and 401 still ends the session', async (t) => {
  const onUnauthorized = t.mock.fn();
  const core = new CoreClient({ onUnauthorized });
  let status = 429;
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>', { status }));
  await assert.rejects(core.me(), { code: 'HTTP_429', status });
  assert.equal(onUnauthorized.mock.callCount(), 0);
  status = 401;
  await assert.rejects(core.me(), { code: 'HTTP_401', status });
  assert.equal(onUnauthorized.mock.callCount(), 1);
});

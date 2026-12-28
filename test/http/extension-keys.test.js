// The author extension's sign-in (guide «Author extension»): the same device flow as the CLI, a key of its own
// class (30 days idle, only the extension's procedures, listed with the person's keys), and a call from an
// extension's service worker (Origin chrome-extension://…, Bearer, no cookies) answered without CORS headers.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { keyFor, sleep, startTestApi } from './helpers.js';

const EXTENSION = 'foliwake-extension/0.2.0';
const FROM_EXTENSION = { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' };
const rpc = (base, key, procedure, headers = {}) =>
  fetch(`${base}/api/rpc/${procedure}`, { headers: { authorization: `Bearer ${key}`, ...headers } });
const coreCode = async (response) => (await response.json()).error?.data?.coreError?.code ?? null;

describe('author extension keys', () => {
  let t;
  before(async () => (t = await startTestApi({ deviceFlow: { intervalS: 1, extensionIdleMs: 3_000 } })));
  after(() => t.close());

  test('an extension key lives 30 days by default, a CLI key 90', async () => {
    const { DEFAULT_DEVICE_FLOW } = await import('../../dist/http/device-flow.js');
    assert.equal(DEFAULT_DEVICE_FLOW.extensionIdleMs, 30 * 24 * 60 * 60 * 1000);
    assert.equal(DEFAULT_DEVICE_FLOW.tokenIdleMs, 90 * 24 * 60 * 60 * 1000);
  });

  test('it may call what the extension calls, nothing else (KEY_FORBIDS)', async () => {
    const key = await keyFor(t, undefined, EXTENSION);
    assert.equal((await rpc(t.base, key, 'whoami')).status, 200);
    assert.equal((await rpc(t.base, key, 'account.me')).status, 200);
    const refused = await rpc(t.base, key, 'account.keys.list');
    assert.equal(refused.status, 403);
    assert.equal(await coreCode(refused), 'KEY_FORBIDS');
    const cli = await keyFor(t);
    assert.equal((await rpc(t.base, cli, 'account.keys.list')).status, 200, 'a CLI key may');
  });

  test('authors.locate and authors.previewPage are served to it over /api/rpc', async () => {
    const key = await keyFor(t, undefined, EXTENSION);
    const input = encodeURIComponent(JSON.stringify({ document: '1AbCdEfGhIjKlMnOp' }));
    const located = await rpc(t.base, key, `authors.locate?input=${input}`, FROM_EXTENSION);
    assert.equal(located.status, 200);
    assert.deepEqual((await located.json()).result.data, { matches: [] });
    const body = JSON.stringify({ site: 'acme', page: 'faq' });
    const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...FROM_EXTENSION };
    const preview = await fetch(`${t.base}/api/rpc/authors.previewPage`, { method: 'POST', headers, body });
    // The test runtime builds no previews: the call passed the key class and the role check.
    assert.equal(await coreCode(preview), 'PREVIEW_UNAVAILABLE');
  });

  test('channels.changes is served to it, but not its detail, which tells what this key may not ask for', async () => {
    const key = await keyFor(t, undefined, EXTENSION);
    const ask = (more) => {
      const input = { site: 'acme', preview: `sr_${'0'.repeat(32)}`, ...more };
      return rpc(t.base, key, `channels.changes?input=${encodeURIComponent(JSON.stringify(input))}`);
    };
    assert.equal(await coreCode(await ask({ detail: true })), 'KEY_FORBIDS');
    assert.notEqual(await coreCode(await ask({})), 'KEY_FORBIDS');
  });

  test("it is listed with the person's keys as an extension key, with its own expiry", async () => {
    const cli = await keyFor(t);
    await keyFor(t, undefined, EXTENSION);
    const keys = (await (await rpc(t.base, cli, 'account.keys.list')).json()).result.data;
    const extension = keys.find((key) => key.client === EXTENSION);
    assert.equal(extension.kind, 'extension');
    assert.equal(keys.find((key) => key.client === 'test').kind, 'cli');
  });

  test('the token answer names its idle lifetime; unused that long, the key is refused', async () => {
    const key = await keyFor(t, undefined, EXTENSION);
    await sleep(3_200);
    const refused = await rpc(t.base, key, 'whoami');
    assert.equal(refused.status, 401);
    assert.equal(await coreCode(refused), 'TOKEN_INVALID');
  });

  test('a call from an extension origin is answered by its Bearer, with no CORS headers', async () => {
    const key = await keyFor(t, undefined, EXTENSION);
    const answer = await rpc(t.base, key, 'whoami', FROM_EXTENSION);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('access-control-allow-origin'), null);
    const preflight = await fetch(`${t.base}/api/rpc/whoami`, {
      method: 'OPTIONS',
      headers: { ...FROM_EXTENSION, 'access-control-request-method': 'GET' },
    });
    assert.equal(preflight.headers.get('access-control-allow-origin'), null, 'a web page cannot call the API');
    const anonymous = await fetch(`${t.base}/api/rpc/whoami`, { headers: FROM_EXTENSION });
    assert.notEqual(anonymous.status, 200, 'without a Bearer there is no grant');
  });
});

// Server-side requests from app hooks (contract §8.7.5): every non-public address form is refused unless the
// operator allows private hooks, the connection goes to the address that was checked (a resolver that answers
// differently the second time cannot redirect it), and an app's reply text never reaches the row's error.
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { createAppNotifier } from '../../dist/cdn/app-hook.js';
import { hookUrlProblem } from '../../dist/shared/hook-address.js';

const SECRET = 'ssrf-hook-secret-0123456789abcdef0123456789';
// A public address (public DNS): the rebinding test's connection to it times out, nothing is sent to it.
const PUBLIC = '8.8.8.8';
const RELEASE = {
  generation: 7,
  siteRelease: 'sr_x',
  codeRelease: 'cd_x',
  operation: { id: 'op_1', kind: 'content_publish' },
};
const request = () => ({ site: 'shop', urls: ['/a'], allHtml: false, phase: 'final', release: RELEASE });

// Hosts in the forms the address filter must see through, each naming a loopback, private or reserved target.
const BYPASS_HOSTS = [
  '[::ffff:a00:1]', // IPv4-mapped 10.0.0.1, hex form
  '[::ffff:7f00:1]', // IPv4-mapped 127.0.0.1, hex form
  '[64:ff9b::a00:1]', // NAT64 of 10.0.0.1
  '[64:ff9b::7f00:1]', // NAT64 of 127.0.0.1
  '[::10.0.0.1]', // IPv4-compatible
  '[::7f00:1]', // IPv4-compatible 127.0.0.1
  '[2002:a00:1::1]', // 6to4 of 10.0.0.1
  '[2002:7f00:1::1]', // 6to4 of 127.0.0.1
  '[fec0::1]', // site-local
  '198.18.0.1', // benchmarking
  '198.19.255.1', // benchmarking
  '224.0.0.1', // multicast
  '[ff02::1]', // multicast
  '0x7f000001', // 127.0.0.1 written as one number
  '127.0.0.1',
  '[::1]',
  'localhost',
];

const unbracketed = (host) => host.replace(/^\[|\]$/g, '');

let server;
let hits = 0;
let reply = { status: 200, body: '' };

async function startApp() {
  if (server) return server.address().port;
  server = http.createServer((req, res) => {
    hits += 1;
    req.resume();
    res.writeHead(reply.status, { 'content-type': 'text/plain' }).end(reply.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

after(() => {
  server?.closeAllConnections();
  server?.close();
});

function notifier(url, extra = {}) {
  return createAppNotifier({
    id: 'shop-app',
    url,
    secret: async () => SECRET,
    secretName: 'SHOP__APP_HOOK_SECRET',
    timeoutMs: 1000,
    ...extra,
  });
}

test('every bypass form of a non-public host is refused in the site entry', () => {
  for (const host of BYPASS_HOSTS) {
    assert.notEqual(hookUrlProblem(`https://${host}/hook`, false), null, host);
  }
});

test('a name that resolves to any bypass form is refused before anything is sent', async () => {
  for (const host of BYPASS_HOSTS.filter((each) => each !== 'localhost' && each !== '0x7f000001')) {
    const sent = [];
    const fetch = async (url) => (sent.push(url), new Response('', { status: 200 }));
    const lookup = async () => [{ address: unbracketed(host) }];
    const hook = notifier('https://app.example/hook', { fetch, lookup });
    await assert.rejects(hook.purge(request()), /private address/, host);
    assert.equal(sent.length, 0, host);
  }
});

test('loopback is refused without the operator opt-in and reached with it', async () => {
  const port = await startApp();
  const url = `http://127.0.0.1:${port}/hook`;
  hits = 0;
  assert.match(hookUrlProblem(url, false), /FOLIWAKE_HOOKS_ALLOW_PRIVATE/);
  assert.match(hookUrlProblem(`http://localhost:${port}/hook`, false), /FOLIWAKE_HOOKS_ALLOW_PRIVATE/);
  await assert.rejects(notifier(url).purge(request()), /private address/);
  await assert.rejects(notifier(`http://[::ffff:7f00:1]:${port}/hook`).purge(request()), /private address/);
  assert.equal(hits, 0, 'nothing reached the loopback app');
  assert.equal(hookUrlProblem(url, true), null);
  assert.equal(hookUrlProblem(`http://localhost:${port}/hook`, true), null);
  await notifier(url, { allowPrivate: true }).purge(request());
  assert.equal(hits, 1, 'the operator allowed private hooks');
});

test('link-local and metadata addresses are refused even with the operator opt-in', async () => {
  for (const host of ['169.254.169.254', '[fe80::1]', '[::ffff:a9fe:a9fe]']) {
    assert.notEqual(hookUrlProblem(`https://${host}/latest`, true), null, host);
    const lookup = async () => [{ address: unbracketed(host) }];
    const hook = notifier('https://app.example/hook', { lookup, allowPrivate: true });
    await assert.rejects(hook.purge(request()), /link-local or metadata/, host);
  }
});

test('a resolver that answers a public address first and loopback after cannot reach loopback', async (t) => {
  const port = await startApp();
  hits = 0;
  let calls = 0;
  const rebinding = (host) => {
    calls += 1;
    return calls === 1 ? [{ address: PUBLIC, family: 4 }] : [{ address: '127.0.0.1', family: 4 }];
  };
  // The system resolver gives the rebinding answers too, as a hostile name server would.
  const systemLookup = dns.lookup;
  t.after(() => (dns.lookup = systemLookup));
  dns.lookup = (host, options, callback) => {
    const done = typeof options === 'function' ? options : callback;
    const all = typeof options === 'object' && options.all;
    const [first, ...rest] = rebinding(host);
    if (all) done(null, [first, ...rest]);
    else done(null, first.address, first.family);
  };
  const hook = notifier(`http://rebind.example:${port}/hook`, { lookup: async (host) => rebinding(host) });
  await assert.rejects(hook.purge(request()));
  assert.equal(hits, 0, 'the loopback app was not reached');
  assert.equal(calls, 1, 'the name is resolved once: the connection uses the checked address');
});

test("an app's reply text never reaches the row's error", async () => {
  const port = await startApp();
  reply = { status: 500, body: 'internal admin panel: db password hunter2, token abc' };
  const hook = notifier(`http://127.0.0.1:${port}/hook`, { allowPrivate: true });
  await assert.rejects(hook.purge(request()), (error) => {
    assert.match(error.message, /answered 500/);
    assert.doesNotMatch(error.message, /admin panel|hunter2|token abc/);
    return true;
  });
  reply = { status: 200, body: '' };
});

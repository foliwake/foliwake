// The request for the list of releases against a server of the test: what is sent, and every limit. Nothing leaves
// this computer: each connection, whatever its host, goes to that server, without TLS.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import https from 'node:https';
import net from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';

import { MAX_FEED_BYTES, requestFeed } from '../../dist/engine-updates/request.js';

const ASSET = 'https://release-assets.githubusercontent.com/file?signature=secret';

let server;
let requests;
let hosts;
let answers;
const sockets = new Set();

class LocalAgent extends https.Agent {
  createConnection({ host }) {
    hosts.push(host);
    return net.connect(server.address().port, '127.0.0.1');
  }
}

const answer = (status, headers = {}, body = '') => {
  const lines = Object.entries({ 'Content-Length': Buffer.byteLength(body), ...headers });
  return [`HTTP/1.1 ${status} X`, ...lines.map(([name, value]) => `${name}: ${value}`), '', body].join('\r\n');
};
const redirect = (location) => answer(302, { Location: location });
const ask = (more = {}) => requestFeed({ agent: new LocalAgent(), ...more });

/** Answers each connection with the next of `answers`: a text, a part of one, one that comes later; null: never. */
function serve(socket) {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => {});
  let text = '';
  socket.on('data', (chunk) => {
    text += chunk;
    if (!text.endsWith('\r\n\r\n')) return;
    requests.push(text);
    const next = answers.shift() ?? null;
    if (typeof next === 'string') socket.end(next);
    else if (next?.partial) socket.write(next.partial);
    else if (next) setTimeout(() => socket.end(next.text), next.afterMs);
  });
}

before(async () => {
  server = net.createServer(serve);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
after(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  [requests, hosts, answers] = [[], [], []];
});

describe('the request', () => {
  test('is exactly this, byte for byte, and says nothing about the installation', async () => {
    answers = [answer(200, {}, '{}')];
    assert.equal(await ask(), '{}');
    assert.deepEqual(hosts, ['github.com']);
    assert.deepEqual(requests, [
      'GET /foliwake/foliwake/releases/latest/download/releases.json HTTP/1.1\r\n' +
        'User-Agent: foliwake\r\n' +
        'Accept-Encoding: identity\r\n' +
        'Connection: close\r\n' +
        'Host: github.com\r\n' +
        '\r\n',
    ]);
  });

  test('follows GitHub to its download host, with the same headers', async () => {
    const tagged = 'https://github.com/foliwake/foliwake/releases/download/v9.8.7/releases.json';
    answers = [redirect(tagged), redirect(ASSET), answer(200, {}, 'list')];
    assert.equal(await ask(), 'list');
    assert.deepEqual(hosts, ['github.com', 'github.com', 'release-assets.githubusercontent.com']);
    const headers = (text) => text.split('\r\n').slice(1, 4);
    assert.deepEqual(headers(requests[2]), headers(requests[0]));
  });

  test('no release yet: null, not a failure', async () => {
    answers = [answer(404, {}, 'Not Found')];
    assert.equal(await ask(), null);
  });
});

describe('what is refused', () => {
  const refuses = async (given, message, more) => {
    answers = given;
    await assert.rejects(ask(more), (error) => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /https?:|github|secret/, 'no address in it');
      return true;
    });
  };

  test('a redirect to another host, to http, to another port, with a password, or to nowhere', async () => {
    const targets = [
      'https://example.com/releases.json',
      'https://github.com.example.com/releases.json',
      'https://api.github.com/releases.json',
      'http://github.com/releases.json',
      'https://github.com:8443/releases.json',
      'https://user:password@github.com/releases.json',
      'https://[',
    ];
    for (const target of targets) {
      requests = [];
      await refuses([redirect(target), answer(200, {}, 'list')], /address that is not allowed/);
      assert.equal(requests.length, 1, `${target} is not asked`);
    }
    await refuses([answer(302)], /address that is not allowed/);
  });

  test('a fourth redirect', async () => {
    await refuses(
      [1, 2, 3, 4].map(() => redirect(ASSET)),
      /too many redirects/,
    );
    assert.equal(requests.length, 4);
  });

  test('more than 64 KiB, whether the length is announced or not', async () => {
    const [allowed, tooLarge] = [MAX_FEED_BYTES, MAX_FEED_BYTES + 1].map((size) => 'x'.repeat(size));
    answers = [answer(200, {}, allowed)];
    assert.equal((await ask()).length, MAX_FEED_BYTES);
    await refuses([answer(200, {}, tooLarge)], /too large/);
    await refuses([`HTTP/1.1 200 X\r\nConnection: close\r\n\r\n${tooLarge}`], /too large/);
  });

  test('another status, an encoded answer, and one that ends too early', async () => {
    await refuses([answer(500)], /status 500/);
    await refuses([redirect(ASSET), answer(404)], /status 404/);
    await refuses([answer(200, { 'Content-Encoding': 'gzip' }, 'x')], /encoded/);
    await refuses([answer(200, { 'Content-Length': 10 }, 'x')], /no connection/);
  });

  test('an answer that comes too late, or stops halfway', async () => {
    await refuses([null], /in time/, { timeoutMs: 100 });
    await refuses([{ partial: 'HTTP/1.1 200 X\r\nContent-Length: 10\r\n\r\nhalf' }], /in time/, { timeoutMs: 100 });
  });

  test('the time is of the whole request, not of each redirect', async () => {
    const slow = { afterMs: 80, text: redirect(ASSET) };
    const started = Date.now();
    await refuses([slow, slow, slow, slow], /in time/, { timeoutMs: 200 });
    assert.ok(Date.now() - started < 320);
    assert.ok(requests.length <= 3);
  });

  test('the stop of the server ends a request at once', async () => {
    const stopping = new AbortController();
    answers = [null];
    const asked = ask({ signal: stopping.signal });
    const rejected = assert.rejects(asked);
    while (requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const started = Date.now();
    stopping.abort();
    await rejected;
    assert.ok(Date.now() - started < 1000);
  });
});

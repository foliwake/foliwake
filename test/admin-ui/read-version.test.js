// How the page asks for the bytes of a version (`readVersion` in admin-ui/src/api/media-files.ts), against a server
// that only listens: with the session's CSRF header, for no more than is wanted, until it is stopped, and with the reason of
// a refusal, however long the answer is.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';

import { importSource } from './ts-source.js';

const { readVersion } = await importSource('api/media-files.ts');
const { CSRF_HEADER } = await importSource('api/client.ts');

const FILE = Buffer.from('0123456789');
const api = { csrfToken: 'the token of the session' };
const of = { site: 'a site', item: 'as_1', version: 3, bytes: FILE.length };
const never = new AbortController().signal;

let server;
let answer;
let asked;
const pageFetch = globalThis.fetch;

before(async () => {
  server = http.createServer((req, res) => {
    asked.push(req);
    answer(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  // In the page an address is of the page's own server.
  globalThis.fetch = (path, init) => pageFetch(`http://127.0.0.1:${port}${path}`, init);
});
after(() => {
  globalThis.fetch = pageFetch;
  server.closeAllConnections();
  server.close();
});

function answering(next) {
  asked = [];
  answer = next;
}

test('a small file is asked for whole, a large one for its first part, with the CSRF header', async () => {
  answering((req, res) => {
    const [, end] = /^bytes=0-(\d+)$/.exec(req.headers.range ?? '') ?? [];
    res.writeHead(end === undefined ? 200 : 206).end(end === undefined ? FILE : FILE.subarray(0, Number(end) + 1));
  });
  assert.equal(Buffer.from(await readVersion(api, of, 10, never)).toString(), '0123456789');
  assert.equal(Buffer.from(await readVersion(api, of, 4, never)).toString(), '0123');
  assert.deepEqual(
    asked.map(({ headers }) => headers.range),
    [undefined, 'bytes=0-3'],
  );
  for (const { method, url, headers } of asked) {
    assert.equal(`${method} ${url}`, 'GET /api/sites/a%20site/media/items/as_1/versions/3');
    assert.equal(headers[CSRF_HEADER.toLowerCase()], api.csrfToken);
  }
});

test('one that is stopped ends the request', async () => {
  const controller = new AbortController();
  let isGone;
  answering((req, res) => {
    isGone = new Promise((resolve) => res.once('close', resolve));
    res.writeHead(200).write(FILE.subarray(0, 2));
    controller.abort();
  });
  await assert.rejects(readVersion(api, of, 10, controller.signal), { name: 'AbortError' });
  await isGone;
  assert.equal(asked.length, 1);
});

test('a refusal says its reason, and one without end is not read to its end', async () => {
  answering((req, res) => res.writeHead(404).end('{"error":{"code":"GONE","message":"It is not there."}}'));
  await assert.rejects(readVersion(api, of, 10, never), { code: 'GONE', message: 'It is not there.' });

  let isGone;
  answering((req, res) => {
    isGone = new Promise((resolve) => res.once('close', resolve));
    res.writeHead(500);
    const more = () => {
      while (!res.destroyed && res.write(Buffer.alloc(16_384, 'x')));
    };
    res.on('drain', more);
    more();
  });
  await assert.rejects(readVersion(api, of, 10, never), { status: 500, code: 'HTTP_500' });
  await isGone;
});

// The S3 adapter's real transport for streamed PUTs (node:http, s3-stream-transport.ts), against a local HTTP
// server: a 200 counts only once the whole body was written (a server that answers 200 and drops the connection
// before it read the body never yields `created`); the metrics count exactly the body bytes written.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { after, test } from 'node:test';

import { createStoreMetrics } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

import { streamOf } from './stream-put-conformance.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const options = (bytes) => ({ bytes: bytes.byteLength, sha256: sha256(bytes) });
const servers = [];
after(() => Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve)))));

/** A server that answers every probe and DELETE normally, and object PUTs as `answerPut` says. */
async function serverWith(answerPut) {
  const server = http.createServer((request, response) => {
    if (request.method !== 'PUT' || request.url.includes('/_probe/')) {
      request.resume();
      request.on('end', () => response.writeHead(200, { etag: '"probe"' }).end());
      return;
    }
    answerPut(request, response);
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

const storeAt = (endpoint, metrics = null) =>
  createS3Store({ endpoint, bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', metrics, timeoutMs: 5000 });

test('a 200 sent before the body was read, then a dropped connection, is never created', async () => {
  const endpoint = await serverWith((request, response) => {
    response.writeHead(200, { etag: '"early"' }).end(() => request.socket.destroy());
  });
  const bytes = randomBytes(8 * 1024 * 1024);
  const write = storeAt(endpoint).putStreamCreateOnly('media/a.bin', streamOf(bytes).stream, options(bytes));
  await assert.rejects(write, (error) => error.name === 'StoreError' && error.kind !== 'ambiguous');
});

test('the metrics count exactly the body bytes written', async () => {
  const endpoint = await serverWith((request, response) => {
    request.resume();
    request.on('end', () => response.writeHead(200, { etag: '"whole"' }).end());
  });
  const metrics = createStoreMetrics();
  const bytes = randomBytes(3 * 1024 * 1024 + 7);
  const result = await storeAt(endpoint, metrics).putStreamCreateOnly(
    'media/b.bin',
    streamOf(bytes).stream,
    options(bytes),
  );
  assert.equal(result.status, 'created');
  const up = metrics.snapshot().bytes.up;
  assert.ok(up >= bytes.byteLength, `${up} bytes counted`); // the checksum probe's few bytes come on top
  assert.ok(up < bytes.byteLength + 100);
});

test('an early 412 from a peer that stops reading ends the request: no socket is left writing', async () => {
  let peer;
  const closed = new Promise((resolve) => {
    peer = resolve;
  });
  const endpoint = await serverWith((request, response) => {
    request.socket.on('close', peer);
    request.pause(); // reads no more, keeps the connection open
    response.writeHead(412).end();
  });
  const bytes = randomBytes(32 * 1024 * 1024);
  const answer = await storeAt(endpoint).putStreamCreateOnly('media/c.bin', streamOf(bytes).stream, options(bytes));
  assert.deepEqual(answer, { status: 'exists' });
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('the socket stayed open')), 3000));
  await Promise.race([closed, timeout]);
});

// The in-memory S3 endpoint of the store tests (test/store/fake-s3.js) behind a real HTTP listener, so a server under
// test reaches it through its own S3 adapter. `delay(method, key)` holds an answer: milliseconds, or 'hang' until
// release(). `loses(method, key)` drops the connection after the request was carried out: it arrived, and its sender
// never hears so. `faults` is the endpoint's own state (test/store/fake-s3.js). `log` holds every request that arrived.
import { createServer } from 'node:http';

import { createS3Store } from '../../dist/store/index.js';
import { deferred } from '../helpers/fake-clock.js';
import { fakeS3 } from '../store/fake-s3.js';

async function bodyOf(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export async function startS3Server({ bucket = 'example-bucket', ...options } = {}) {
  const s3 = fakeS3({ bucket, ...options });
  const state = { delay: () => 0, loses: () => false };
  const hung = [];
  const log = [];
  const held = (method, key) => {
    const ms = state.delay(method, key);
    if (ms !== 'hang') return new Promise((resolve) => setTimeout(resolve, ms));
    const gate = deferred();
    hung.push(gate);
    return gate.promise;
  };
  async function answer(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    log.push([req.method, key]);
    const body = req.method === 'PUT' ? await bodyOf(req) : undefined;
    await held(req.method, key);
    const got = await s3.fetch(new Request(url, { method: req.method, headers: { ...req.headers }, body }));
    if (state.loses(req.method, key)) return req.socket.destroy();
    res.writeHead(got.status, Object.fromEntries(got.headers));
    return res.end(Buffer.from(await got.arrayBuffer()));
  }
  // A fault that resets the connection throws.
  const server = createServer((req, res) => void answer(req, res).catch(() => req.socket.destroy()));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const release = () => hung.splice(0).forEach((gate) => gate.resolve());
  return {
    endpoint,
    bucket,
    log,
    state,
    faults: s3.state,
    release,
    count: (method) => log.filter(([called]) => called === method).length,
    /** Writes past the listener, so a fixture is not delayed or logged. */
    store: createS3Store(s3.options),
    async close() {
      release();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// The in-memory S3 endpoint of the store tests (test/store/fake-s3.js) behind a real HTTP listener, so a server under
// test reaches it through its own S3 adapter. `delay(method, key)` holds an answer: milliseconds, or 'hang' until
// release(). `log` holds every request that arrived.
import { createServer } from 'node:http';

import { createS3Store } from '../../dist/store/index.js';
import { deferred } from '../helpers/fake-clock.js';
import { fakeS3 } from '../store/fake-s3.js';

export async function startS3Server({ bucket = 'example-bucket' } = {}) {
  const s3 = fakeS3({ bucket });
  const state = { delay: () => 0 };
  const hung = [];
  const log = [];
  const held = (method, key) => {
    const ms = state.delay(method, key);
    if (ms !== 'hang') return new Promise((resolve) => setTimeout(resolve, ms));
    const gate = deferred();
    hung.push(gate);
    return gate.promise;
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    log.push([req.method, key]);
    await held(req.method, key);
    const answer = await s3.fetch(new Request(url, { method: req.method, headers: { ...req.headers } }));
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const release = () => hung.splice(0).forEach((gate) => gate.resolve());
  return {
    endpoint,
    bucket,
    log,
    state,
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

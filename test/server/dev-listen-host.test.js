// The dev server listens on 127.0.0.1 unless FOLIWAKE_DEV_LISTEN_HOST names another address: `foliwake dev` of
// @foliwake/cli runs it in a container of the image with 0.0.0.0 and publishes the port on the host's loopback.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';

import { DEFAULT_HOST, devListenHost, startDevServer } from '../../dist/server/server.js';
import { createWorkspace } from '../integration/helpers.js';

const saved = process.env.FOLIWAKE_DEV_LISTEN_HOST;

/** The status of GET / on 127.0.0.1:`port` with this Host header (fetch does not let a page set it). */
function statusWithHost(port, host) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/', headers: { host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
  });
}
after(() => {
  if (saved === undefined) delete process.env.FOLIWAKE_DEV_LISTEN_HOST;
  else process.env.FOLIWAKE_DEV_LISTEN_HOST = saved;
});

test('the listen address: 127.0.0.1 by default, an IP address from the variable, anything else refused', () => {
  assert.equal(devListenHost({}), DEFAULT_HOST);
  assert.equal(devListenHost({ FOLIWAKE_DEV_LISTEN_HOST: '' }), DEFAULT_HOST);
  assert.equal(devListenHost({ FOLIWAKE_DEV_LISTEN_HOST: '0.0.0.0' }), '0.0.0.0');
  assert.equal(devListenHost({ FOLIWAKE_DEV_LISTEN_HOST: '::' }), '::');
  assert.throws(() => devListenHost({ FOLIWAKE_DEV_LISTEN_HOST: 'example.com' }), /must be an IP address/);
});

test('the server listens where the variable says, and still answers loopback host names only', async () => {
  const workspace = await createWorkspace();
  process.env.FOLIWAKE_DEV_LISTEN_HOST = '0.0.0.0';
  const server = await startDevServer({ cwd: workspace.cwd, port: 0, log() {} });
  try {
    const { address, port } = server.address();
    assert.equal(address, '0.0.0.0');
    assert.equal(await statusWithHost(port, `127.0.0.1:${port}`), 200);
    assert.equal(await statusWithHost(port, 'example.com'), 421);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  process.env.FOLIWAKE_DEV_LISTEN_HOST = 'not-an-address';
  await assert.rejects(startDevServer({ cwd: workspace.cwd, port: 0, log() {} }), /must be an IP address/);
  await workspace.remove();
});

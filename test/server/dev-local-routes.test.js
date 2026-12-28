// Files of the working directory whose folders look like an asset prefix (`_assets/code/…`, `_assets/media/…`) or like
// a file that is only downloaded (`demo.fwdl/`): both dev servers answer them by their own routes, before any rule for
// the addresses of stored files.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createRemoteDevServer } from '../../dist/server/remote-dev.js';
import { createDevServer } from '../../dist/server/server.js';
import { assertPolicy } from '../helpers/download-site.js';
import { request } from '../helpers/ranges-only-site.js';
import { SVG, writeFiles } from '../integration/dev-collections-site.js';
import { cleanupAll, makeWorkspace } from '../publish/helpers.js';

const T = { timeout: 60_000 };
const HASH = '0123456789abcdef'.repeat(4);
const MENU = '/templates/shop/_assets/code/menu.js';
const HASHED = `/templates/shop/_assets/media/${HASH}.svg`;
const HASHED_PNG = `/templates/shop/_assets/media/${HASH}.png`;
const SCRIPT = '/scripts/demo.fwdl/app.js';
const ICON = '/collections/shop/_assets/media/icon.png';
const JS = 'text/javascript; charset=utf-8';
const PAGE = '<!doctype html><html lang="en"><body><main><h1>Deployed</h1></main></body></html>';

const FILES = {
  'templates/shop/shop.json': { label: 'Shop', paths: ['/shop/**'] },
  [MENU.slice(1)]: 'export const menu = 1;\n',
  [HASHED.slice(1)]: SVG,
  [HASHED_PNG.slice(1)]: 'template picture',
  [SCRIPT.slice(1)]: 'export const demo = 1;\n',
  [ICON.slice(1)]: 'collection picture',
};
/** The local files both servers have a route for, each with its type. */
const LOCAL = { [MENU]: JS, [HASHED]: 'image/svg+xml', [HASHED_PNG]: 'image/png', [SCRIPT]: JS };

/** The stored files of the deployed site: it has a page at every other address. */
const DEPLOYED = {
  [`/media/${HASH}.png`]: ['deployed picture', 'image/png'],
  [`/media/${HASH}.mp3`]: ['deployed recording', 'audio/mpeg'],
  [`/media/${HASH}.fwdl`]: ['deployed download', 'application/octet-stream'],
};

const quiet = () => {};
const listening = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

let cwd;
before(async () => {
  cwd = await makeWorkspace();
  await writeFiles(cwd, FILES);
});
after(cleanupAll);

async function assertFile(port, address, type) {
  const answer = await request(port, address);
  assert.deepEqual([answer.status, answer.headers['content-type']], [200, type], address);
  assert.equal(answer.body.toString(), FILES[address.slice(1)], address);
  const head = await request(port, address, { method: 'HEAD' });
  assert.deepEqual([head.status, head.body.length], [200, 0], address);
}

describe('foliwake dev', T, () => {
  let server;
  let port;
  before(async () => {
    const collections = { entities: async () => null, files: async () => [], inputs: async () => [] };
    server = createDevServer({ cwd, collections, log: quiet });
    port = await listening(server);
    await request(port, '/'); // the templates are known once a page was built
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  test('its local files are served at their own addresses', async () => {
    for (const [address, type] of Object.entries(LOCAL)) await assertFile(port, address, type);
    await assertFile(port, ICON, 'image/png');
  });

  test('an address under an asset prefix is no file of it, as before', async () => {
    for (const address of [`/news/_fw/media/${HASH}.png`, `/news/_fw${SCRIPT}`, `/news/_fw/media/${HASH}.fwdl`]) {
      assert.equal((await request(port, address)).status, 404, address);
    }
  });
});

describe('foliwake dev --remote', T, () => {
  const fetched = [];
  let server;
  let port;
  before(async () => {
    const target = { channel: 'live', origin: 'https://files.example.com', auth: null, from: 'test' };
    const deployedSite = async (url) => {
      fetched.push(url.pathname);
      const [body, type] = DEPLOYED[url.pathname] ?? [PAGE, 'text/html; charset=utf-8'];
      return new Response(body, { headers: { 'Content-Type': type } });
    };
    server = createRemoteDevServer({ cwd, target, authorization: null, log: quiet, fetch: deployedSite });
    port = await listening(server);
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  test('its local files are served at their own addresses, and nothing is fetched for them', async () => {
    fetched.length = 0;
    for (const [address, type] of Object.entries(LOCAL)) await assertFile(port, address, type);
    assert.deepEqual(fetched, []);
  });

  test('every other address is asked of the deployed site as it was sent', async () => {
    const addresses = [ICON, '/news/_fw/code/cd_1/app.js', '/files/demo.fwdl/guide'];
    for (const address of addresses) {
      fetched.length = 0;
      assert.equal((await request(port, address)).status, 200, address);
      assert.deepEqual(fetched, [address]);
    }
  });

  for (const [stored, [body, type]] of Object.entries(DEPLOYED)) {
    test(`${type} under an asset prefix is the deployed file, asked for by its default address`, async () => {
      fetched.length = 0;
      const answer = await request(port, `/news/_fw${stored}`);
      assert.deepEqual([answer.status, answer.body.toString()], [200, body]);
      assert.equal(answer.headers['content-type'], type);
      assert.deepEqual(fetched, [stored]);
    });
  }

  test('a file that is only downloaded has its policy at each of its addresses', async () => {
    const stored = `/media/${HASH}.fwdl`;
    for (const prefix of ['', '/news/_fw', '/templates/shop/_assets', '/collections/_a']) {
      fetched.length = 0;
      const answer = await request(port, `${prefix}${stored}`);
      assert.equal(answer.status, 200, prefix);
      assertPolicy(answer, prefix);
      assert.deepEqual(fetched, [stored], prefix);
    }
  });
});

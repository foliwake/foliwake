// `data refresh-caches` after an engine update (src/server/cache-refresh.ts): an app subscriber is told
// last, with `all: true` and `operation.kind: engine_update` (contract §8.7.2).
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { refreshAllHtml } from '../../dist/server/cache-refresh.js';

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

function receiver() {
  const received = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      received.push({ event: request.headers['foliwake-event'], body: JSON.parse(body) });
      response.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, received })));
}

async function configWithApp(url) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-refresh-app-'));
  dirs.push(dir);
  const app = { provider: 'app', id: 'local-app', url, secretEnv: 'ONE__APP_HOOK_SECRET' };
  const site = {
    id: 'one',
    code: { root: '../code', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../content' } }],
    storage: {
      endpoint: 'http://127.0.0.1:8333',
      bucket: 'foliwake-one',
      accessKeyEnv: 'ACCESS',
      secretKeyEnv: 'SECRET',
    },
    stateDir: './state',
    liveHosts: ['one.localhost'],
    previewBaseHost: 'preview.one.localhost',
    cache: { providers: [app] },
  };
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, JSON.stringify({ version: 1, sites: [site], cache: { url: 'http://127.0.0.1:8090' } }));
  return file;
}

test('an engine update tells the app `all`, as engine_update', async (t) => {
  const { server, received } = await receiver();
  t.after(() => server.close());
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  // The app listens on loopback: the operator allows private hooks.
  const hookSecret = { ONE__APP_HOOK_SECRET: 'refresh-secret-0123456789abcdef', FOLIWAKE_HOOKS_ALLOW_PRIVATE: '1' };
  Object.assign(process.env, { ACCESS: 'a', SECRET: 's', ...hookSecret });
  const file = await configWithApp(`http://localhost:${server.address().port}/hook`);
  assert.deepEqual(await refreshAllHtml(file), [{ site: 'one', result: 'refreshed' }]);
  assert.equal(received.length, 1);
  const { event, body } = received[0];
  assert.equal(event, 'delivery.settled');
  assert.equal(body.all, true);
  assert.equal(body.operation.kind, 'engine_update');
  assert.equal(body.verified, false);
});

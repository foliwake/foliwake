// A site whose binding could not be read at start-up is gated
// (503) until its store answers; then it is verified before delivery.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { startSitesOrigin } from '@foliwake/origin/server';
import { createMemoryStore } from '../../dist/store/memory.js';

function get(port, host) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/help', headers: { Host: host } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
}

const site = (id, store) => ({ id, store, liveHosts: [`${id}.localhost`], previewBaseHost: `preview.${id}.localhost`, authToken: null, defaultBranch: 'main', storageTarget: `mem/${id}` });
const binding = (id) => Buffer.from(JSON.stringify({ schema: 'site-binding/1', site: id, storage_target: `mem/${id}`, created_at: 'x', adopted: false }));

test('an unreadable store at start-up is retried; a matching binding enables it, a foreign one keeps it closed', async () => {
  const a = createMemoryStore();
  const b = createMemoryStore();
  const c = createMemoryStore();
  await b.putCreateOnly('site.json', binding('b'), 'application/json');
  await c.putCreateOnly('site.json', binding('someone-else'), 'application/json');
  for (const store of [b, c]) store.injectFault({ op: 'get', key: 'site.json', when: 'before', kind: 'unavailable', times: 1 });
  const server = await startSitesOrigin({ channel: 'live', port: 0, sites: [site('a', a), site('b', b), site('c', c)], log() {} });
  const port = server.address().port;
  try {
    assert.equal(await get(port, 'a.localhost'), 404, 'healthy site serves (nothing published)');
    assert.equal(await get(port, 'b.localhost'), 404, 'b verified on its first request after the store recovered');
    assert.equal(await get(port, 'c.localhost'), 503, 'c is bound to another site: never served');
    assert.equal(await get(port, 'c.localhost'), 503);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { createSiteContext } from '../../dist/sites/context.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { dbIn, makeWorkspace } from './helpers.js';
import { REDIRECT_PROBE } from '@foliwake/release-formats/redirects';

export function inventory(t) {
  const old = process.env.FOLIWAKE_REDIRECT_ORIGINS;
  t.after(() => {
    if (old === undefined) delete process.env.FOLIWAKE_REDIRECT_ORIGINS;
    else process.env.FOLIWAKE_REDIRECT_ORIGINS = old;
  });
  return (channels) => {
    process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: channels });
  };
}

export async function listener(t, channel) {
  const state = { calls: [], level: 2, channel, site: 'local', kind: 'origin' };
  const server = http.createServer((request, response) => {
    assert.equal(request.method, 'HEAD');
    assert.equal(request.url, REDIRECT_PROBE);
    const nonce = request.headers['x-foliwake-probe'];
    assert.match(nonce, /^[a-f0-9]{32}$/);
    assert.ok(!state.calls.includes(nonce));
    state.calls.push(nonce);
    const fields = [state.level, state.site, state.channel, state.nonce ?? nonce, state.kind];
    if (state.level !== null) response.setHeader('X-Foliwake-Settings', fields.join(' '));
    response.writeHead(state.status ?? (channel === 'preview' ? 401 : 204));
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  state.url = 'http://127.0.0.1:' + server.address().port;
  return state;
}

export async function siteContext(t, hooks = {}) {
  const cwd = await makeWorkspace();
  const store = createMemoryStore();
  const contentRoot = path.join(cwd, 'content');
  const site = {
    id: 'local',
    codeRoot: cwd,
    contentRoot,
    stateDir: path.join(cwd, '.foliwake'),
    dbPath: dbIn(cwd),
    storageTarget: 'test',
    sources: [{ id: 'content', plugin: 'local-markdown', settings: { root: contentRoot } }],
    cache: {},
  };
  const context = await createSiteContext(site, { store, purger: null });
  t.after(() => context.close());
  const publisher = await context.openPublisher({ requireBinding: false, hooks });
  const branches = await context.openBranches({ requireBinding: false, hooks });
  const origin = await listener(t, 'live');
  inventory(t)({ live: [origin.url], preview: [origin.url] });
  return { cwd, store, branches, publisher, origin };
}

export function done(result) {
  assert.equal(result.state, 'done', JSON.stringify(result));
  return result;
}

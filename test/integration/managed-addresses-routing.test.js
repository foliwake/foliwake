// Managed site addresses end to end on the origin: a project file with
// installation `addresses` and two sites (ultra, gadget) that configure no
// hosts. The loader's resolved sites feed the live and preview listeners
// exactly as `foliwake serve` does; every derived host routes to its own site,
// branch hosts `<branch>--<site>.<previewDomain>` resolve inside that site's
// store only, and unknown hosts / sites / branches keep their 404s.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createBranchManager } from '../../dist/branches/index.js';
import { startSitesOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { exampleBranchUrl } from '../../dist/sites/addresses.js';
import { parseProjectConfig } from '../../dist/sites/config.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from './helpers.js';

const TOKEN = { ultra: 'managed-routing-token-ultra-0123456789', gadget: 'managed-routing-token-gadget-012345678' };
const auth = (token) => ({ Authorization: `Basic ${Buffer.from(`preview:${token}`).toString('base64')}` });

function request(port, pathname, { host, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('managed addresses: derived hosts route to their own site', () => {
  let workspace;
  const stores = {};
  const publishers = {};
  const managers = {};
  let project;
  let live;
  let preview;

  before(async () => {
    workspace = await createWorkspace();
    const site = (id) => ({ id, code: { root: '.', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-${id}` }, stateDir: `./.state-${id}` });
    project = await parseProjectConfig({
      raw: { version: 1, addresses: { liveDomain: 'live.foliwake.test', previewDomain: 'preview.foliwake.test' }, sites: [site('ultra'), site('gadget')] },
      file: path.join(workspace.cwd, 'foliwake.config.json'),
      env: {},
    });
    for (const id of ['ultra', 'gadget']) {
      stores[id] = createMemoryStore();
      const dbPath = path.join(workspace.cwd, `.foliwake-${id}`, 'publisher.sqlite');
      publishers[id] = await createPublisher({ store: stores[id], dbPath, cwd: workspace.cwd, site: id, settleDelayMs: 5 });
      managers[id] = await createBranchManager({ store: stores[id], dbPath, defaultBranch: 'main' });
      // ultra publishes /questions, gadget does not: a page tells the sites apart.
      for (const result of [await publishers[id].init({ requestedBy: 'test' }), await publishers[id].publish({ pages: id === 'ultra' ? ['home', 'questions'] : ['home'], requestedBy: 'test' })]) {
        assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
      }
      assert.equal((await publishers[id].preview({ requestedBy: 'test' })).state, 'done');
    }
    assert.equal((await managers.ultra.bootstrap({ requestedBy: 'test' })).state, 'done');
    // Exactly what `foliwake serve all` passes to the listeners (src/cli/commands.ts runServeSites).
    const sites = (channel) =>
      [...project.sites.values()].map((s) => ({ id: s.id, store: stores[s.id], liveHosts: s.liveHosts, previewBaseHost: s.previewBaseHost, defaultBranch: s.defaultBranch, authToken: channel === 'preview' ? TOKEN[s.id] : null, ...(s.branchHostDomain ? { branchHostDomain: s.branchHostDomain, org: s.addresses.orgLabel } : {}) }));
    const l = await startSitesOrigin({ channel: 'live', port: 0, sites: sites('live'), log() {} });
    const p = await startSitesOrigin({ channel: 'preview', port: 0, sites: sites('preview'), log() {} });
    live = { port: l.address().port, close: () => new Promise((r) => l.close(r)) };
    preview = { port: p.address().port, close: () => new Promise((r) => p.close(r)) };
  });

  after(async () => {
    for (const id of Object.keys(publishers)) {
      publishers[id].close();
      managers[id].close();
    }
    await live?.close();
    await preview?.close();
    await workspace?.remove();
  });

  test('the loader derived distinct hosts for ultra and gadget', () => {
    const ultra = project.sites.get('ultra');
    const gadget = project.sites.get('gadget');
    assert.deepEqual([ultra.liveHosts, ultra.previewBaseHost, ultra.branchHostDomain], [['ultra--default.live.foliwake.test', 'ultra.live.foliwake.test'], 'ultra.preview.foliwake.test', 'preview.foliwake.test']);
    assert.deepEqual([gadget.liveHosts, gadget.previewBaseHost, gadget.branchHostDomain], [['gadget--default.live.foliwake.test', 'gadget.live.foliwake.test'], 'gadget.preview.foliwake.test', 'preview.foliwake.test']);
    assert.equal(exampleBranchUrl(ultra.addresses, 'ultra', 'main'), 'https://main--ultra--default.preview.foliwake.test/');
  });

  test('live and preview hosts route to their own site', async () => {
    for (const [host, siteId, status] of [
      ['ultra--default.live.foliwake.test', 'ultra', 200],
      ['ultra.live.foliwake.test', 'ultra', 200], // the old managed host stays an alias
      ['gadget--default.live.foliwake.test', 'gadget', 404],
      ['gadget.live.foliwake.test', 'gadget', 404],
    ]) {
      const res = await request(live.port, '/questions', { host });
      assert.equal(res.status, status, host);
      if (status === 200) assert.equal(res.headers['x-foliwake-site'], siteId);
      assert.equal((await request(live.port, '/', { host })).headers['x-foliwake-site'], siteId, `${host} /`);
    }
    for (const id of ['ultra', 'gadget']) {
      const res = await request(preview.port, '/', { host: `${id}.preview.foliwake.test`, headers: auth(TOKEN[id]) });
      assert.equal(res.status, 200, id);
      assert.equal(res.headers['x-foliwake-site'], id);
      // Another site's token does not open this site's preview.
      assert.equal((await request(preview.port, '/', { host: `${id}.preview.foliwake.test`, headers: auth(TOKEN[id === 'ultra' ? 'gadget' : 'ultra']) })).status, 401);
    }
  });

  test('site-qualified branch hosts resolve in their own site only; unknown hosts, sites and branches keep their 404s', async () => {
    for (const host of ['main--ultra--default.preview.foliwake.test', 'main--ultra.preview.foliwake.test']) {
      assert.equal((await request(preview.port, '/questions', { host, headers: auth(TOKEN.ultra) })).headers['x-preview-branch'], 'main', host);
    }
    assert.equal((await request(preview.port, '/questions', { host: 'main--ultra--other.preview.foliwake.test', headers: auth(TOKEN.ultra) })).status, 404, 'another org');
    const branch = await request(preview.port, '/questions', { host: 'main--ultra--default.preview.foliwake.test', headers: auth(TOKEN.ultra) });
    assert.equal(branch.status, 200);
    assert.equal(branch.headers['x-foliwake-site'], 'ultra');
    assert.equal(branch.headers['x-preview-branch'], 'main');
    const cross = await request(preview.port, '/questions', { host: 'main--gadget.preview.foliwake.test', headers: auth(TOKEN.gadget) });
    assert.equal(cross.status, 404, 'gadget has no branch main');
    assert.match(cross.text, /Unknown branch preview/);
    for (const host of ['main--nosuchsite.preview.foliwake.test', 'random.preview.foliwake.test', 'x.ultra.live.foliwake.test', 'ultra.foliwake.test']) {
      const res = await request(preview.port, '/', { host, headers: auth(TOKEN.ultra) });
      assert.equal(res.status, 404, host);
      assert.equal(res.headers['x-foliwake-site'], undefined, host);
    }
    for (const host of ['nosuchsite.live.foliwake.test', 'ultra.preview.foliwake.test', 'main--ultra.preview.foliwake.test']) {
      const res = await request(live.port, '/', { host });
      assert.equal(res.status, 404, `live ${host}`);
      assert.equal(res.headers['x-foliwake-site'], undefined, `live ${host}`);
    }
  });
});

import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BROKER_CONTRACT, WORKER_READ_LIMITS } from '@foliwake/origin/server';
import { brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { compileGlob } from '@foliwake/release-formats/query';
import { createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';
import { cleanupAll } from '../publish/helpers.js';
import { committed, workspace } from './publisher.js';
import { origin } from './origin.js';

after(cleanupAll);

const redirects = { supportsFormat: async () => true };
const settings = 'version: 1\nchrome:\n  header: /nav\nredirects:\n  from:\n    - path: moves.csv\n';
const access = 'version: 1\nallow: ["/**"]\ndeny: ["/locked", "/hidden/*"]\n';
const grant = (token) => ({ authorization: 'Bearer ' + token });
const verifyToken = async (token, { path }) => token === 'both' || token === path.slice(1);
const rows = [
  '/*,/new,',
  '/old/*,/*#part,308',
  '/hidden/*,/*,',
  '/old/no,/absent,',
  '/old/exact,/new,302',
  '/old/terminal,/new,',
  '/closed/*,,410',
  '/moved,/new,',
];

for (const worker of [false, true]) {
  test(
    (worker ? 'Worker' : 'Node') + ' resolves only public, displayable final pages under the pinned shell',
    async (t) => {
      const site = await workspace(t, undefined, { files: { access, settings }, redirects });
      const { publisher, store } = site;
      for (const name of ['nav', 'locked', 'blocked']) await site.page(name);
      await site.table(rows.join('\n'));
      const preview = committed(await publisher.preview());
      const pages = ['new', 'nav', 'locked', 'blocked'];
      const id = committed(await site.publish(preview, pages, { acceptRedirectOmissions: true }));
      const control = { verifyToken, emergencyDeny: [compileGlob('/blocked')] };
      let reader = store;
      if (worker) {
        const broker = createReadBroker({ store, site: 'local', ...control, limits: WORKER_READ_LIMITS });
        const rpc = brokerEntrypoint(() => broker);
        reader = createBrokerStore(rpc, WORKER_READ_LIMITS.maxObjectBytes);
        control.redirect = (...args) => rpc.redirect(BROKER_CONTRACT, ...args);
        for (const path of ['/old/nav', '/old/locked', '/old/absent', '/old/blocked', '/old/no', '/new']) {
          assert.equal(await broker.redirect(id, path, null), null, path);
        }
        const resolved = await broker.redirect(id, '/old/NEW', null);
        assert.deepEqual(resolved, { source: '/old/NEW', status: 308, destination: '/new#part' });
        assert.equal(await broker.redirect(id, '/hidden/locked', 'hidden/locked'), null);
      }
      const cached = [];
      const responseCache = { put: (...args) => cached.push(args), match: async () => undefined };
      const get = await origin(t, reader, { access: control, responseCache });
      const absent = await get('/old/absent');
      assert.equal(absent.status, 404);
      assert.equal(absent.headers['cache-control'], 'no-store');
      for (const name of ['nav', 'locked', 'blocked', 'moved', 'no', 'bad.name']) {
        const response = await get('/old/' + name);
        assert.equal(response.status, absent.status);
        assert.equal(response.body, absent.body);
        assert.deepEqual(response.headers, absent.headers);
      }
      assert.equal(cached.length, 0);
      assert.equal((await get('/old/locked', grant('locked'))).headers.location, '/locked#part');
      assert.equal((await get('/hidden/locked', grant('hidden/locked'))).status, 404);
      assert.equal((await get('/hidden/locked', grant('both'))).headers.location, '/locked');
      assert.equal((await get('/old/NEW/?a=1', {}, 'HEAD')).headers.location, '/new?a=1#part');
      assert.equal((await get('/old/exact')).status, 302);
      assert.equal((await get('/closed/anything')).status, 410);
      assert.equal((await get('/new')).status, 200);
      assert.equal((await get('/old')).headers.location, '/new');
    },
  );
}

import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { REDIRECT_PROBE } from '@foliwake/release-formats/redirects';
import { startOrigin } from '@foliwake/origin/server';
import { redirectDelivery } from '../../dist/sites/redirect-delivery.js';
import { cleanupAll, open, readJson } from '../publish/helpers.js';
import { requester } from './origin.js';
import { committed, workspace } from './publisher.js';

after(cleanupAll);

test('legacy challenges stay exact and negotiated replies include the least capable reader', async (t) => {
  const { store } = await workspace(t);
  const old = process.env.FOLIWAKE_REDIRECT_ORIGINS;
  t.after(() => {
    if (old === undefined) delete process.env.FOLIWAKE_REDIRECT_ORIGINS;
    else process.env.FOLIWAKE_REDIRECT_ORIGINS = old;
  });
  const urls = [];
  const headers = { 'X-Foliwake-Probe': 'a'.repeat(32) };
  let broker = true;
  const access = { verifyToken: async () => false, redirect: async () => null, redirectReady: async () => broker };
  for (const options of [{}, { access }]) {
    const server = await startOrigin({ store, port: 0, ...options });
    const get = requester(t, server);
    urls.push('http://127.0.0.1:' + server.address().port);
    const response = await get(REDIRECT_PROBE, headers, 'HEAD');
    const kind = options.access ? 'worker' : 'origin';
    const expected = ['foliwake-redirects/1', 'local', 'live', headers['X-Foliwake-Probe'], kind];
    assert.equal(response.headers['x-foliwake-redirects'], expected.join(' '));
  }
  process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: { live: urls } });
  const check = redirectDelivery({ id: 'local', cache: { several: { cloudflare: {}, varnish: true } } });
  assert.equal(await check('live'), true);
  for (const [version, ok] of [
    [true, false],
    [1, false],
    [2, true],
    [3, true],
    [false, false],
  ]) {
    broker = version;
    assert.equal(await check('live', undefined, 2), ok);
  }
});

class Stopped extends Error {}

async function setup(t) {
  const max = { preview: 2, live: 2 };
  const calls = [];
  const supportsFormat = async (channel, explain, required) => {
    calls.push([channel, required]);
    return required <= max[channel];
  };
  const settings = { redirects: { supportsFormat }, purger: null };
  let stop = false;
  const beforeCas = () => {
    if (stop) throw new Stopped();
  };
  const site = await workspace(t, undefined, { ...settings, hooks: { beforeCas } });
  async function interrupt(run, expected = [['live', 2]]) {
    stop = true;
    await assert.rejects(run(), Stopped);
    max.live = 1;
    calls.length = 0;
    const recovering = await open(site.cwd, site.store, settings);
    t.after(() => recovering.close());
    const { operations } = await recovering.recover();
    assert.deepEqual(calls, expected);
    return operations[0];
  }
  return { ...site, max, calls, interrupt };
}

test('an exact-only reader blocks prefixes even for a retained preview and a migration', async (t) => {
  const { publisher, table, publish, max, prepareCode, release } = await setup(t);
  committed(await publish(committed(await publisher.preview()), ['new']));
  await table('/old/*,/*,');
  max.preview = 1;
  assert.equal((await publisher.preview()).redirects.accepted, false);
  assert.ok((await release('preview')).rules.has('/old'));
  max.preview = 2;
  const id = committed(await publisher.preview());
  max.live = 1;
  assert.equal((await publish(id)).code, 'PUBLISH_REDIRECTS_UNSUPPORTED');
  const next = await prepareCode('# pending\n');
  const preview = committed(await publisher.prepareMigration(next));
  const done = await publisher.commitMigration({ preview });
  committed(done);
  assert.equal(done.redirects.accepted, false);
  assert.ok((await release()).rules.has('/old'));
});

test('unpublish refuses the submitted format independently of the page', async (t) => {
  const { publisher, table, publish, max, release } = await setup(t);
  committed(await publish(committed(await publisher.preview()), ['new']));
  await table('/retired/*,,410');
  const preview = committed(await publisher.preview());
  max.live = 1;
  const result = await publisher.unpublish({ pages: ['new'], includeRedirects: true, expect: { preview } });
  committed(result);
  assert.equal(result.redirects.accepted, false);
  assert.equal((await release()).rules.size, 0);
});

test('recovery checks the required version and fences a combined publication', async (t) => {
  const { publisher, publish, interrupt, table, release } = await setup(t);
  await table('/old/*,/*,');
  const id = committed(await publisher.preview());
  const result = await interrupt(() => publish(id, ['new']));
  assert.deepEqual(result.accepted, { pages: true, redirects: false });
  assert.equal((await release()).sr.redirects, undefined);
});

test('an unsupported full rollback is atomic both immediately and during recovery', async (t) => {
  const { publisher, publish, interrupt, table, max, store } = await setup(t);
  await table('/old/*,/*,');
  const to = committed(await publish(committed(await publisher.preview()), ['new']));
  await table('/gone,,410');
  const current = committed(await publish(committed(await publisher.preview())));
  const live = async () => (await readJson(store, 'refs/live.json')).site_release;
  max.live = 1;
  assert.equal((await publisher.rollback({ to })).code, 'PUBLISH_REDIRECTS_UNSUPPORTED');
  assert.equal(await live(), current);
  max.live = 2;
  const result = await interrupt(() => publisher.rollback({ to }));
  assert.equal(result.code, 'PUBLISH_REDIRECTS_UNSUPPORTED');
  assert.equal(await live(), current);
});

for (const [format, first] of [
  [1, '/old,/new,'],
  [2, '/old/*,/*,'],
]) {
  test('a stopped reserve allows page changes, omissions and rollback in format ' + format, async (t) => {
    const { publisher, table, publish, page, max, calls, release, prepareCode } = await setup(t);
    await page('other');
    await table(first + '\n/older,/other,');
    const original = committed(await publish(committed(await publisher.preview()), ['new', 'other']));
    assert.deepEqual(calls.splice(0), [
      ['preview', format],
      ['live', format],
    ]);
    max.preview = 0;
    max.live = 0;
    await page('extra');
    committed(await publisher.preview({ pages: ['extra'] }));
    committed(await publisher.publish({ pages: ['extra'] }));
    assert.equal((await release('preview')).rules.size, 2);
    assert.equal((await release()).rules.size, 2);
    committed(await publisher.unpublish({ pages: ['extra'] }));
    committed(await publisher.unpublish({ pages: ['other'] }));
    assert.deepEqual([...(await release()).rules.keys()], [first.split(',')[0]]);
    committed(await publisher.rollback({ to: original }));
    assert.equal((await release()).rules.size, 2);
    const code = await prepareCode('# update\n');
    const preview = committed(await publisher.prepareMigration(code));
    committed(await publisher.commitMigration({ preview }));
    assert.equal((await release()).rules.size, 2);
    assert.deepEqual(calls, []);
  });

  test('recovery can finish removing a target without a reader in format ' + format, async (t) => {
    const { publisher, table, publish, interrupt, page, release } = await setup(t);
    await page('other');
    await table(first + '\n/older,/other,');
    committed(await publish(committed(await publisher.preview()), ['new', 'other']));
    const result = await interrupt(() => publisher.unpublish({ pages: ['other'] }), []);
    committed(result);
    assert.deepEqual([...(await release()).rules.keys()], [first.split(',')[0]]);
  });
}

test('changing a prefix answer checks each channel even when its format stays the same', async (t) => {
  const { publisher, table, publish, calls, max, release } = await setup(t);
  await table('/old/*,/*,');
  committed(await publish(committed(await publisher.preview()), ['new']));
  calls.length = 0;
  max.live = 0;
  await table('/old/*,/*,302');
  const preview = committed(await publisher.preview());
  assert.equal((await publish(preview)).code, 'PUBLISH_REDIRECTS_UNSUPPORTED');
  assert.equal((await release()).rules.get('/old/*').status, 301);
  assert.deepEqual(calls, [
    ['preview', 2],
    ['live', 2],
  ]);
});

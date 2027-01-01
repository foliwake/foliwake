// Bundle as ESM with node:* and cloudflare:* external. Run with workerd test crawler.wd-test.
import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import { httpServerHandler } from 'cloudflare:node';
import { Buffer } from 'node:buffer';
import { digestBytes } from '@foliwake/versioned-repository/canonical';
import { createMemoryStore } from '@foliwake/versioned-repository/store';
import { REDIRECT_SCHEMA, redirectKey } from '@foliwake/release-formats/redirect-object';
import { brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { BROKER_CONTRACT, WORKER_READ_LIMITS, createOrigin } from '@foliwake/origin/server';
import { createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';

const source = (i) => '/archive/' + String(i).padStart(155, '0');
const count = 20000;

async function fixture(store) {
  const site = 'sr_' + 'a'.repeat(32);
  const access = Buffer.from('version: 1\nallow: ["/**"]\n');
  const record = { schema: 'code-release/1', files: { 'access.yaml': digestBytes(access) }, shell: 'shell.json' };
  const code = codeReleaseId(record);
  const content = 'cr_' + 'c'.repeat(64);
  const tables = [{ source: 'content', path: 'moves.csv', tab: null }];
  const rows = Array.from({ length: count }, (_, i) => [source(i), '/today', 301, false, 0, i + 2]);
  const bytes = Buffer.from(JSON.stringify({ rows, schema: REDIRECT_SCHEMA, tables }));
  const redirects = { format: REDIRECT_SCHEMA, digest: digestBytes(bytes), rows: count, bytes: bytes.length };
  const put = (key, data) => store.putCreateOnly(key, Buffer.from(JSON.stringify(data)));
  await store.putCreateOnly(redirectKey(redirects.digest), bytes);
  await store.putCreateOnly('code/' + code + '/access.yaml', access);
  await put('refs/live.json', { site_release: site, generation: 1 });
  await put('site-releases/' + site + '.json', { code_release: code, content_release: content, redirects });
  await put('content-releases/' + content + '.json', { entries: { '/today': {} } });
  await put('code-releases/' + code + '.json', record);
  store.log.length = 0;
  return redirects;
}

export default {
  async test(_controller, env, ctx) {
    const raw = createMemoryStore();
    const manifest = await fixture(raw);
    const verifyToken = async () => false;
    const limits = WORKER_READ_LIMITS;
    const broker = createReadBroker({ store: raw, site: 'local', verifyToken, limits });
    const rpc = brokerEntrypoint(() => broker);
    const redirect = (...args) => rpc.redirect(BROKER_CONTRACT, ...args);
    const store = createBrokerStore(rpc, limits.maxObjectBytes);
    const origin = createOrigin({ store, readLimits: limits, access: { verifyToken, redirect } });
    origin.listen(8080);
    const handler = httpServerHandler({ port: 8080 });
    const requests = 1000;
    let cold;
    for (let i = 0; i < requests; i++) {
      const request = new Request('https://example.com' + source(i) + '/?v=1');
      const response = await handler.fetch(request, env, ctx);
      if (response.status !== 301 || response.headers.get('location') !== '/today?v=1') {
        throw new Error('Unexpected answer ' + response.status);
      }
      await response.arrayBuffer();
      if (!i) cold = raw.log.length;
    }
    const reads = raw.log.length;
    const tables = raw.log.filter(([, key]) => key.startsWith('redirects/')).length;
    if (tables !== 1 || reads !== cold + 2 * (requests - 1)) throw new Error(JSON.stringify({ reads, tables, cold }));
    console.log(JSON.stringify({ bytes: manifest.bytes, requests, reads, tables, cold }));
    origin.close();
  },
};

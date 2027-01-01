import '../isolate-ledger.js';
import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { BROKER_CONTRACT, WORKER_READ_LIMITS } from '@foliwake/origin/server';
import { PREFIX_SCHEMA, INLINE_LIMITS, REDIRECT_LIMITS, redirectKey } from '@foliwake/release-formats/redirect-object';
import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';
import { createMemoryStore } from '@foliwake/versioned-repository/store';
import { createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';
import { buildRedirectObject, storeRedirects } from '../../dist/redirects/object.js';
import { origin } from './origin.js';

const limits = WORKER_READ_LIMITS;
const verifyToken = async () => false;

function content() {
  const entries = {};
  for (let i = 0; i < 18000; i++) {
    const page = 'page-' + i;
    const metadata = { title: page, description: 'x'.repeat(508), components: [] };
    entries['/' + page] = { page_id: page, metadata, body: 'sha256:' + 'f'.repeat(64) };
  }
  const record = { entries, padding: '' };
  record.padding = 'x'.repeat(limits.maxObjectBytes - JSON.stringify(record).length);
  return Buffer.from(JSON.stringify(record));
}

function table(size) {
  const rows = [];
  if (size !== 1000) rows.push(['/*', '/en/*', 301, false, 0, 2]);
  while (rows.length < Math.min(size, 1000)) {
    rows.push(['/old-' + String(rows.length).padStart(4, '0') + '/*', '/new/*', 301, false, 0, rows.length + 2]);
  }
  while (rows.length < size) {
    rows.push(['/z' + String(rows.length).padStart(5, '0'), null, 410, false, 0, rows.length + 2]);
  }
  const tables = [{ source: 'content', path: 'moves.csv', tab: null }];
  const pack = () => canonicalBytes({ rows, tables, suppressed: [], schema: PREFIX_SCHEMA });
  if (size >= INLINE_LIMITS.rows) {
    const max = size === INLINE_LIMITS.rows ? INLINE_LIMITS.bytes : REDIRECT_LIMITS.bytes - 36000;
    const extra = max - pack().length;
    const exact = size - 1000;
    for (const [i, row] of rows.slice(1000).entries()) {
      row[0] += 'x'.repeat(Math.floor(extra / exact) + Number(i < extra % exact));
    }
  }
  const rules = rows.map(([source, destination, status, , , row]) => ({
    source,
    destination,
    status,
    at: { ...tables[0], row },
  }));
  const review = { accepted: true, rules, suppressed: new Set(), errors: [] };
  const build = buildRedirectObject(review);
  assert.ok(build, JSON.stringify(review.errors));
  return build;
}

async function fixture(size) {
  const raw = createMemoryStore();
  const site = 'sr_' + 'a'.repeat(32);
  const access = Buffer.from('version: 1\nallow: ["/**"]\n');
  const record = { schema: 'code-release/1', files: { 'access.yaml': digestBytes(access) }, shell: 'shell.json' };
  const code = codeReleaseId(record);
  const cr = 'cr_' + 'c'.repeat(64);
  const build = table(size);
  const { redirects } = await storeRedirects(raw, '', build);
  const bytes = build.parts.reduce((sum, part) => sum + part.bytes.length, redirects.bytes);
  assert.ok(bytes <= REDIRECT_LIMITS.bytes);
  if (size === REDIRECT_LIMITS.rows) assert.ok(bytes > REDIRECT_LIMITS.bytes - 8192);
  const put = (key, data) => raw.putCreateOnly(key, canonicalBytes(data));
  await raw.putCreateOnly('content-releases/' + cr + '.json', content());
  await put('refs/live.json', { site_release: site, generation: 1 });
  await put('site-releases/' + site + '.json', { code_release: code, content_release: cr, redirects });
  await raw.putCreateOnly('code/' + code + '/access.yaml', access);
  await put('code-releases/' + code + '.json', record);
  await put('code/' + code + '/shell.json', {});
  raw.log.length = 0;
  return { raw, bytes, root: redirectKey(redirects.digest) };
}

async function reader(t, raw, worker) {
  if (!worker) return origin(t, raw, { readLimits: limits });
  const broker = createReadBroker({ store: raw, site: 'local', verifyToken, limits });
  const rpc = brokerEntrypoint(() => broker);
  const redirect = (...args) => rpc.redirect(BROKER_CONTRACT, ...args);
  const store = createBrokerStore(rpc, limits.maxObjectBytes);
  return origin(t, store, { readLimits: limits, access: { verifyToken, redirect } });
}

for (const worker of [false, true]) {
  for (const size of [1000, 1, INLINE_LIMITS.rows, REDIRECT_LIMITS.rows]) {
    test((worker ? 'broker' : 'direct') + ' bounded 404 reads with ' + size + ' rows', async (t) => {
      const { raw, bytes, root } = await fixture(size);
      const get = await reader(t, raw, worker);
      global.gc?.();
      const before = process.memoryUsage();
      const cpu = process.cpuUsage();
      const begin = performance.now();
      assert.equal((await get('/missing')).status, 404);
      const coldMs = performance.now() - begin;
      const used = process.cpuUsage(cpu);
      const coldCpuMs = (used.user + used.system) / 1000;
      const coldReads = raw.log.length;
      const redirects = raw.log.filter(([, key]) => key.startsWith('redirects/'));
      assert.equal(redirects.length, size > 1000 ? 2 : 1);
      assert.equal(redirects[0][1], root);
      let peak = 0;
      async function sample(random) {
        const start = performance.now();
        const base = raw.log.length;
        const count = 250;
        for (let i = 0; i < count; i++) {
          const path = random ? '/bot/' + Math.floor(Math.random() * 1e12) : '/missing';
          const prior = raw.log.length;
          const answer = await get(path);
          const partReads = raw.log.slice(prior).filter(([, key]) => key.startsWith('redirects/'));
          assert.ok(partReads.length <= (random && size > 1000 ? 1 : 0));
          assert.equal(answer.status, 404);
          assert.equal(answer.headers['cache-control'], 'no-store');
          const m = process.memoryUsage();
          peak = Math.max(peak, m.heapUsed + m.external - before.heapUsed - before.external);
        }
        const ms = (performance.now() - start) / count;
        const reads = (raw.log.length - base) / count;
        const extra = raw.log.slice(base).filter(([, key]) => key.startsWith('redirects/') && key !== root);
        assert.equal(raw.log.length - base - extra.length, (worker ? 2 : 1) * count);
        assert.ok(extra.length <= (random ? count : 0));
        return { ms, reads };
      }
      const repeated = await sample(false);
      if (size === INLINE_LIMITS.rows) {
        // Once every part fits beside the content, even a different address needs only fresh references.
        const paths = Array.from({ length: 250 }, (_, i) => '/again/' + i);
        for (const path of paths) assert.equal((await get(path)).status, 404);
        const base = raw.log.length;
        for (const path of paths) assert.equal((await get(path)).status, 404);
        assert.equal(raw.log.length - base, paths.length * (worker ? 2 : 1));
      }
      const random = await sample(true);
      const peakMiB = peak / 2 ** 20;
      const rssKiB = process.resourceUsage().maxRSS;
      t.diagnostic(JSON.stringify({ bytes, coldReads, coldMs, coldCpuMs, repeated, random, peakMiB, rssKiB }));
    });
  }
}

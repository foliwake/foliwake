import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { isOpenPath, parseAccessConfig } from '@foliwake/release-formats/access';
import { visibility } from '../../dist/core/redirects/access.js';
import { listCache, visibleRows } from '../../dist/core/redirects/list-cache.js';
import { cleanupAll } from '../publish/helpers.js';
import { configured, publishFirst } from './site.js';

after(cleanupAll);
const site = 'local';
const channel = 'preview';

function deepBatch() {
  const addresses = Array.from({ length: 488 }, (_, i) => '/a'.repeat(1020) + '/' + i);
  const input = { site, channel, addresses };
  const remaining = 1_000_000 - Buffer.byteLength(JSON.stringify(input));
  addresses[0] += '?' + 'x'.repeat(remaining - 1);
  assert.equal(Buffer.byteLength(JSON.stringify(input)), 1_000_000);
  return input;
}

// `share`: the longest gap as a part of the whole run, which does not depend on the speed of the computer.
async function measure(t, name, run, share) {
  const start = performance.now();
  let last = start;
  let longest = 0;
  let ticks = 0;
  function tick() {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    ticks++;
  }
  const timer = setInterval(tick, 1);
  try {
    return await run();
  } finally {
    clearInterval(timer);
    tick();
    const elapsed = (last - start).toFixed(1);
    t.diagnostic(`${name} took ${elapsed} ms, longest gap ${longest.toFixed(1)} ms, ${ticks - 1} ticks`);
    // Without giving way the scans held it for seconds, and no timer ran. A busy computer adds pauses of its own.
    if (!name.endsWith(' next')) assert.ok(ticks > 4, 'timers ran throughout ' + name);
    assert.ok(longest < 250, name + ' held the event loop for ' + longest + ' ms');
    if (share) assert.ok(longest < (last - start) * share, name + ' ran mostly in one piece of ' + longest + ' ms');
  }
}

test('large lists and deep batches let timers run between groups of access checks', async (t) => {
  const deny = Array.from({ length: 199 }, (_, i) => '/**/x' + i + '/**');
  const access = 'version: 1\nallow: ["/**"]\ndeny: ' + JSON.stringify(deny) + '\n';
  const { author, table, wait } = await configured(t, { access });
  await table(Array.from({ length: 20000 }, (_, i) => '/old-' + i + ',/new,').join('\n'));
  await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  for (const view of [channel, 'changes']) {
    const list = (cursor) => author.redirects.list({ site, channel: view, cursor });
    const first = await measure(t, view, () => list());
    assert.equal(first.total, 20000);
    const second = await measure(t, view + ' next', () => list(first.cursor));
    assert.equal(second.total, first.total);
    assert.notDeepEqual(first.rows, second.rows);
  }
  const short = Array.from({ length: 1000 }, (_, i) => '/old-' + i);
  const batch = (input) => author.redirects.testBatch(input);
  const hits = await measure(t, 'short', () => batch({ site, channel, addresses: short }));
  assert.ok(hits.answers.every((answer) => answer.status === 301));
  const deep = deepBatch();
  const misses = await measure(t, 'deep', () => batch(deep));
  assert.ok(misses.answers.every((answer) => answer.status === 404));
});

test('a check of a large table with a problem in every row gives way between its stages', async (t) => {
  const { author, table } = await publishFirst(t);
  await table(Array.from({ length: 20000 }, (_, i) => '/old-' + i + ',/missing,').join('\n'));
  const check = (cursor) => author.redirects.check({ site, channel, cursor });
  // In one piece, reading the rows, compiling and ordering took almost half of the check.
  const first = await measure(t, 'check', () => check(), 1 / 3);
  assert.equal(first.total, 20000);
  const second = await measure(t, 'check next', () => check(first.cursor));
  assert.equal(second.fingerprint, first.fingerprint);
});

test('one decision per path and policy, including denials, across pages', async (t) => {
  const yaml = Buffer.from('version: 1\nallow: ["/**"]\ndeny: ["/closed"]\n');
  const { config } = parseAccessConfig(yaml);
  const allow = t.mock.fn(Array.prototype.some);
  config.allow.some = allow;
  const facts = { access: { digest: 'one', config } };
  const cache = listCache();
  const build = async () => {
    const access = visibility([facts, facts]);
    const { add, entry } = visibleRows();
    for (const source of ['/one', '/two', '/closed', '/closed']) {
      const rule = { source, destination: '/target' };
      if (await access.visible(rule)) add(rule);
    }
    return entry;
  };
  const first = await cache('pair', build);
  assert.equal(first.length, 2);
  assert.equal(allow.mock.callCount(), 4);
  assert.equal(await cache('pair', build), first);
  assert.equal(allow.mock.callCount(), 4);
});

test('the cache evicts least recently used lists by bytes and never retains an oversized result', async () => {
  const cache = listCache(100);
  const get = (key, bytes) => cache(key, async () => ({ rows: [], bytes }));
  const a = await get('a', 45);
  const b = await get('b', 45);
  assert.equal(await get('a', 45), a);
  await get('c', 40);
  assert.equal(await get('a', 45), a);
  assert.notEqual(await get('b', 45), b);
  assert.notEqual(await get('large', 101), await get('large', 101));
});

test('deep paths still require an allow and honor denials on either release', async () => {
  const policy = (digest, deny) => {
    const bytes = Buffer.from('version: 1\nallow: ["/docs/**"]\ndeny: ["/**/' + deny + '/**"]\n');
    const { config } = parseAccessConfig(bytes);
    return { access: { digest, config } };
  };
  const policies = [policy('live', 'closed'), policy('preview', 'hidden')];
  const { open } = visibility(policies);
  const folder = '/a'.repeat(256);
  for (const path of [folder, '/docs' + folder, '/docs' + folder + '/closed', '/docs' + folder + '/hidden']) {
    const expected = policies.every(({ access }) => isOpenPath(access.config, path));
    assert.equal(await open(path), expected);
  }
});

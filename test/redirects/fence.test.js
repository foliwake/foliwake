// Fences on a store whose tokens come from the content, as the ETags of S3 and R2 do: the same bytes give the same token
// back, so a fence that repeats earlier bytes would let a write land that recovery has refused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';
import { fencedRef } from '../../dist/publish/commit-unknown.js';
import { cleanupAll, live, open } from '../publish/helpers.js';
import { committed, workspace } from './publisher.js';

after(cleanupAll);

const tokenOf = (body) => `"${createHash('md5').update(body).digest('hex')}"`;

/** A store in memory whose token of an object is the hash of its bytes. */
function contentTokens() {
  const inner = createMemoryStore();
  const known = (found) => (found.status === 'ok' ? { ...found, token: tokenOf(found.body) } : found);
  return {
    ...inner,
    get: async (key, ...rest) => known(await inner.get(key, ...rest)),
    async putIfMatch(key, bytes, token, type) {
      const now = await inner.get(key);
      if (now.status !== 'ok') return { status: 'missing' };
      if (tokenOf(now.body) !== token) return { status: 'precondition_failed' };
      const written = await inner.putIfMatch(key, bytes, now.token, type);
      return written.status === 'ok' ? { ...written, token: tokenOf(bytes) } : written;
    },
  };
}

class Stopped extends Error {}

/** A `beforeCas` that notes the write about to be sent and stops the process, as if its answer never came. */
function stopping() {
  const stop = { sent: null };
  stop.beforeCas = ({ cas_body: body, base }) => {
    stop.sent = { body: Buffer.from(body), token: base.ref_token };
    throw new Stopped();
  };
  return stop;
}

test('a replacement that recovery refused cannot land later: its fence gives no earlier token back', async (t) => {
  const store = contentTokens();
  const site = await workspace(t, async () => true, { store });
  const preview = committed(await site.publisher.preview());
  const before = (await live(store)).ref;
  const redirects = (isReady) => ({ redirects: { supportsFormat: async () => isReady }, purger: null });

  const first = stopping();
  const publishing = await open(site.cwd, store, { ...redirects(true), hooks: first });
  const request = { pages: ['new'], expect: { preview }, includeRedirects: true };
  await assert.rejects(publishing.publish(request), Stopped);
  publishing.close();

  // Without redirects at the delivery, recovery fences that write and sends a replacement of its own.
  const second = stopping();
  const replacing = await open(site.cwd, store, { ...redirects(false), hooks: second });
  await assert.rejects(replacing.recover(), Stopped);
  replacing.close();
  assert.notEqual(second.sent.token, first.sent.token);

  await site.page('new', 'A later draft');
  committed(await site.publisher.preview());
  const recovering = await open(site.cwd, store, redirects(false));
  t.after(() => recovering.close());
  const { operations } = await recovering.recover();
  assert.deepEqual([operations[0].state, operations[0].code], ['failed', 'PUBLISH_PREVIEW_CHANGED']);
  for (const { body, token } of [first.sent, second.sent]) {
    assert.equal((await store.putIfMatch('refs/live.json', body, token)).status, 'precondition_failed');
  }
  const { ref } = await live(store);
  assert.deepEqual(ref, { ...before, fenced_by: operations[0].operationId, fences: 2 });

  committed(await recovering.publish({ pages: ['new'] }));
  const next = (await live(store)).ref;
  assert.deepEqual([next.generation, next.fenced_by, next.fences], [before.generation + 1, undefined, undefined]);
});

test('no two fences of one reference are alike, also of operations that take turns', () => {
  const ref = { schema: 'site-ref/1', generation: 4, site_release: 'sr_x' };
  const seen = [ref];
  for (const operation of ['op_a', 'op_a', 'op_b', 'op_a', 'op_b']) seen.push(fencedRef(seen.at(-1), operation));
  assert.deepEqual(seen[1], { ...ref, fenced_by: 'op_a' }, 'the first one is as it always was');
  assert.deepEqual(fencedRef({ ...ref, fenced_by: 'op_a' }, 'op_a').fences, 2, 'after a fence of an older engine');
  assert.equal(new Set(seen.map((one) => JSON.stringify(one))).size, seen.length);
});

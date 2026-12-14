// The store conformance suite (C1–C5), the capability probe and the
// ambiguous-outcome checks against Cloudflare R2. Missing credentials skip with
// a visible reason; that is a verification gap, not a pass.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { checkStoreCapabilities } from '../../dist/store/index.js';
import { StoreError } from '../../dist/store/errors.js';
import { defineConformance } from './conformance.js';
import { lostResponseFetch, isPut, rand } from './helpers.js';
import { loadR2Env, r2Run } from './r2-env.js';
import { defineRangedReads } from './ranged-reads.js';
import { defineStreamPutConformance } from './stream-put-conformance.js';

const r2 = loadR2Env();
const skip = r2.missing ? `NOT VERIFIED: ${r2.missing}` : false;

describe('Cloudflare R2 conformance (C1–C5)', { skip }, () => {
  let run;
  let second;
  before(() => {
    run = r2Run(r2.config);
    second = r2Run(r2.config);
    second.store = { ...run.store, get: (key) => second.base.get(run.prefix + key) };
  });
  after(async () => {
    const deleted = await run.cleanup();
    console.log(`# R2 cleanup: ${deleted} object(s) under ${run.prefix}`);
  });
  defineConformance(() => ({ store: run.store, secondClient: second.store }), { prefix: 'conformance/' });

  test('capability probe accepts R2', async () => {
    const result = await checkStoreCapabilities(run.store);
    assert.equal(result.ok, true, result.failures.join('; '));
  });
});

// The streaming put contract (file-layer §6.2): whether R2 takes a streamed PUT with Content-Length,
// If-None-Match: * and x-amz-checksum-sha256 is confirmed only by this suite.
describe('Cloudflare R2 streaming put', { skip }, () => {
  let run;
  before(() => {
    run = r2Run(r2.config);
  });
  after(async () => {
    await run.cleanup();
  });
  defineStreamPutConformance(() => ({ store: run.store }), { readsBeforeExists: true });
});

describe('Cloudflare R2 ambiguous outcomes (C6)', { skip }, () => {
  let run;
  let lossy;
  before(() => {
    run = r2Run(r2.config);
    lossy = r2Run(r2.config, { fetch: lostResponseFetch({ match: isPut, times: 1 }) });
  });
  after(async () => {
    await run.cleanup();
  });

  test('a lost CAS response is ambiguous; the identical resend gets 412 and nothing applies twice', async () => {
    const key = `${lossy.prefix}refs/live.json`;
    const first = await run.base.putCreateOnly(key, rand('gen1'), 'application/json');
    assert.equal(first.status, 'created');
    const gen2 = rand('gen2');
    await assert.rejects(lossy.base.putIfMatch(key, gen2, first.token, 'application/json'), (error) => error instanceof StoreError && error.kind === 'ambiguous');
    const now = await run.base.get(key);
    assert.ok(now.body.equals(gen2), 'the write applied although the response was lost');
    const resend = await run.base.putIfMatch(key, gen2, first.token, 'application/json');
    assert.equal(resend.status, 'precondition_failed');
    // Clean up the lossy run's objects through the normal client.
    lossy.cleanupTarget = key;
    await lossy.cleanup();
  });
});

describe('Cloudflare R2 ranged reads', { skip }, () => {
  let run;
  let store;
  before(() => {
    run = r2Run(r2.config);
    store = {
      putCreateOnly: (key, bytes, type) => run.base.putCreateOnly(run.prefix + key, bytes, type),
      getStream: (key, options) => run.base.getStream(run.prefix + key, options),
    };
  });
  after(async () => {
    await run.cleanup();
  });
  defineRangedReads(() => ({ store }));
});

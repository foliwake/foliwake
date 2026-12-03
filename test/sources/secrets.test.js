// Runtime secret registration, URL-path scrubbing and approved-fetch error
// texts . Formerly part of egress-unit.test.js, whose
// other cases covered the removed Git transport.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createApprovedFetch } from '../../dist/sources/approved-fetch.js';
import { MAX_REGISTERED_SECRETS, SecretSet, stripUrlPaths } from '../../dist/sources/secrets.js';

describe('runtime secrets and URL scrubbing', () => {
  test('registerSecret: dedupe is free, the 65th distinct value throws a RangeError without the value, short values are refused', () => {
    const set = new SecretSet(['configured-secret']);
    for (let i = 0; i < MAX_REGISTERED_SECRETS; i++) set.register(`runtime-token-${String(i).padStart(4, '0')}`);
    set.register('runtime-token-0000'); // again: free
    let error;
    try {
      set.register('runtime-token-overflow-value');
    } catch (e) {
      error = e;
    }
    assert.ok(error instanceof RangeError);
    assert.ok(!error.message.includes('overflow-value') && !String(error.stack).includes('runtime-token-overflow-value'));
    assert.throws(() => set.register('shrt-7c'), (e) => e instanceof TypeError && !e.message.includes('shrt-7c'));
    assert.equal(set.redact('a runtime-token-0042 b configured-secret'), 'a [redacted] b [redacted]');
    set.close();
    set.register('after-close-token-value'); // ignored after the session
    assert.equal(set.redact('after-close-token-value'), 'after-close-token-value');
  });
  test('URL paths and queries never reach diagnostics or logs (scheme, host, port only)', () => {
    assert.equal(stripUrlPaths("fatal: unable to access 'https://git.test:8443/org/repo.git/?x=1': error"), "fatal: unable to access 'https://git.test:8443': error");
    assert.equal(stripUrlPaths('see https://user:pw@h.test/p?q#f and http://h.test'), 'see https://[redacted]@h.test and http://h.test');
  });
  test('approved fetch errors name scheme and host only and carry no cause (refusals, library errors, redirects)', async () => {
    const fetch = createApprovedFetch({ signal: new AbortController().signal, deadline: Date.now() + 10_000, limits: { maxItems: 1, maxPageBytes: 1000, maxMediaBytes: 1000, maxRequests: 10 }, budget: { requests: 0 }, policy: { allowHosts: [] } });
    for (const url of ['http://127.0.0.1:9/private/path?token=abc', 'https://no-such-host.invalid/secret/path?token=abc']) {
      const error = await fetch(url).then(() => null, (e) => e);
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes('/private') && !error.message.includes('/secret') && !error.message.includes('token=abc'), error.message);
      assert.equal(error.cause, undefined);
    }
    // a library-level error (an invalid header value reaches node:http) is wrapped too
    const allowed = createApprovedFetch({ signal: new AbortController().signal, deadline: Date.now() + 10_000, limits: { maxItems: 1, maxPageBytes: 1000, maxMediaBytes: 1000, maxRequests: 10 }, budget: { requests: 0 }, policy: { allowHosts: ['127.0.0.1'] } });
    const error = await allowed('http://127.0.0.1:9/a/b?token=abc', { headers: { 'x-bad': 'v\u0000x' } }).then(() => null, (e) => e);
    assert.ok(error && !error.message.includes('/a/b') && !error.message.includes('token=abc') && error.cause === undefined, error?.message);
  });
});

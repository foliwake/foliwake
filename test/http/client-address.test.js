// Behind a proxy without FOLIWAKE_TRUST_PROXY every browser shares the proxy's address, so one
// client's limit is everyone's: the server says so once, as soon as X-Forwarded-For arrives.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startTestApi } from './helpers.js';

const forwardedWarnings = (lines) => lines.filter((line) => /X-Forwarded-For/.test(line));

test('X-Forwarded-For without trust-proxy: one warning, however many requests', async () => {
  const lines = [];
  const t = await startTestApi({ trustProxy: false, warn: (line) => lines.push(line) });
  try {
    for (let i = 0; i < 3; i++) {
      await fetch(`${t.base}/auth/sign-in?returnTo=%2Fdevice`, { headers: { 'x-forwarded-for': `203.0.113.${i}` } });
    }
    const warnings = forwardedWarnings(lines);
    assert.equal(warnings.length, 1, lines.join('\n'));
    assert.match(warnings[0], /FOLIWAKE_TRUST_PROXY/);
  } finally {
    await t.close();
  }
});

test('no warning with trust-proxy on, nor without the header', async () => {
  for (const [trustProxy, headers] of [
    [true, { 'x-forwarded-for': '203.0.113.9' }],
    [false, {}],
  ]) {
    const lines = [];
    const t = await startTestApi({ trustProxy, warn: (line) => lines.push(line) });
    try {
      await fetch(`${t.base}/auth/sign-in?returnTo=%2Fdevice`, { headers });
      assert.deepEqual(forwardedWarnings(lines), []);
    } finally {
      await t.close();
    }
  }
});

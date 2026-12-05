// A failed sync's problems as the dashboard shows them (src/admin/sync-step.ts stepProblems): whole-source
// failures in plain words with what to do, the engine's text and code kept for support, and the time a
// rate-limited host may be asked again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { stepProblems } from '../../dist/admin/sync-step.js';

const site = {
  id: 'demo',
  codeRoot: '/srv/demo/code',
  stateDir: '/srv/demo/state',
  sources: [{ id: 'demo-git', plugin: 'git-markdown', settings: {} }],
};
const raw =
  'plugin "git-markdown" scan: SOURCE_RATE_LIMITED: the host\'s remaining request budget for this account (43, reserve 50) does not cover the download';
const limited = (retryAfterMs) => ({
  source: 'demo-git',
  code: 'SOURCE_RATE_LIMITED',
  ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  diagnostics: [
    {
      code: 'SOURCE_RATE_LIMITED',
      severity: 'error',
      operation: 'sync',
      source: 'demo-git',
      nativeId: null,
      origin: null,
      message: raw,
      fix: null,
      retryable: true,
    },
  ],
});

test('a rate limit reads in plain words with what to do; the raw text and code stay for support', () => {
  const before = Date.now();
  const [problem] = stepProblems(site, limited(90_000));
  assert.equal(problem.code, 'SOURCE_RATE_LIMITED');
  assert.doesNotMatch(problem.message, /SOURCE_|plugin "/);
  assert.match(problem.message, /limiting requests/);
  assert.match(problem.hint, /access token/);
  assert.match(problem.details, /SOURCE_RATE_LIMITED: the host's remaining request budget/);
  const retryAt = Date.parse(problem.facts.retryAt);
  assert.ok(retryAt >= before + 90_000 && retryAt <= Date.now() + 90_000, problem.facts.retryAt);
});

test('without a reported wait there is no retry time', () => {
  const [problem] = stepProblems(site, limited(undefined));
  assert.equal(problem.facts.retryAt, undefined);
});

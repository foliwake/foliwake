// The Code view's reads (src/admin/code-rollout.ts): the view does not wait for the branch previews,
// which `/code-rollout/branches` reads on their own, and it asks core for no operation list.
// Through a fake core caller: no store, no admin process.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CodeRollout } from '../../dist/admin/code-rollout.js';

const SR = (c) => `sr_${c.repeat(32)}`;
const CD = (c) => `cd_${c.repeat(64)}`;

/** A site without storage: the view reads nothing from a bucket. */
const site = { id: 'acme', store: null, missingCredentials: [], configFile: '/nowhere/foliwake.config.json' };
const grant = { principal: 'operator:cli', installation: true, memberships: [] };

const status = () => ({
  site: 'acme',
  org: 'acme-org',
  live: null,
  preview: null,
  previewVersion: null,
  operations: [],
  codeRollout: {
    pending: null,
    lastAttempt: null,
    rollbackTo: null,
    liveIsRollback: false,
    mode: 'auto',
    lastDeploy: null,
  },
});

const branchRow = {
  branch: 'feature-x',
  isDefault: false,
  codeRelease: CD('a'),
  sourceRevision: null,
  committedAt: '2026-12-01T10:00:00.000Z',
  retired: null,
  readableUrl: null,
  siteBranchUrl: null,
  previewUrl: 'https://feature-x.example.test/',
};

const never = () => new Promise(() => {});

/** A CodeRollout whose core answers `answers`; `calls` records what it was asked. */
function rolloutWith(answers) {
  const calls = { status: [], branches: 0 };
  const core = {
    sites: { status: (input) => (calls.status.push(input), answers.status()) },
    branches: { list: () => ((calls.branches += 1), answers.branches()) },
  };
  return { rollout: new CodeRollout({}, () => core), calls };
}

const get = (rollout, rest) => rollout.api({ method: 'GET', rest, site, grant }, null);

/** Settles within `ms`, or fails: a read that waits for one that never ends would hang. */
const within = (promise, ms = 2000) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)),
  ]);

test('the view answers while the branch previews are still being read; it never reads them', async () => {
  const { rollout, calls } = rolloutWith({ status: async () => status(), branches: never });
  const [code, view] = await within(get(rollout, '/code-rollout'));
  assert.equal(code, 200);
  assert.equal(view.available, true);
  assert.equal('branches' in view, false, 'branch previews are read by /code-rollout/branches');
  assert.equal(calls.branches, 0);
});

test('the view asks core for no operation list', async () => {
  const { rollout, calls } = rolloutWith({ status: async () => status(), branches: never });
  await within(get(rollout, '/code-rollout'));
  assert.deepEqual(calls.status, [{ site: 'acme', operations: 'none' }]);
});

test('branch previews answer on their own, while status is still being read', async () => {
  const { rollout, calls } = rolloutWith({
    status: never,
    branches: async () => [branchRow, { ...branchRow, branch: 'old', retired: { at: 'x' } }],
  });
  const [code, branches] = await within(get(rollout, '/code-rollout/branches'));
  assert.equal(code, 200);
  assert.deepEqual(branches, {
    available: true,
    items: [
      {
        branch: 'feature-x',
        isDefault: false,
        codeRelease: CD('a'),
        sourceRevision: null,
        updatedAt: '2026-12-01T10:00:00.000Z',
        url: 'https://feature-x.example.test/',
      },
    ],
  });
  assert.equal(calls.status.length, 0);
});

test('branch previews that cannot be read say why; the view is not affected', async () => {
  const failing = async () => {
    throw new Error('store unavailable');
  };
  const { rollout } = rolloutWith({
    status: async () => ({ ...status(), codeRollout: { ...status().codeRollout, rollbackTo: SR('0') } }),
    branches: failing,
  });
  const [, branches] = await get(rollout, '/code-rollout/branches');
  assert.equal(branches.available, false);
  assert.equal(typeof branches.reason, 'string');
  const [code, view] = await get(rollout, '/code-rollout');
  assert.equal(code, 200);
  assert.equal(view.rollbackTo, SR('0'));
  assert.equal(view.rollbackTarget, null, 'no storage: one step back is not read');
});

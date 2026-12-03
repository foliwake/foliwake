// A runtime with one site, whose reader answers what a test gives it.
import { strict as assert } from 'node:assert';

export const BUCKET = 'acme-private-bucket';
export const SECRET = 'hunter2-secret-value';

export const operator = { principal: 'operator:cli', installation: true, memberships: [] };
export const memberOf = (...organizations) => ({ principal: 'account:acc_u1', installation: false, memberships: organizations.map((org) => ({ org, role: 'admin', live: false, sites: null })) });
export const asRole = (org, role, { live = false, sites = null } = {}) => ({ principal: 'account:acc_u1', installation: false, memberships: [{ org, role, live, sites }] });

export const emptyStatus = () => ({ live: null, preview: null, operations: [], pendingInvalidations: 0, pendingByCache: [], cache: { configured: false, target: null } });

export function fakeRuntime({ org, status = emptyStatus, previewVersion = async () => null } = {}) {
  const calls = { opened: 0, closed: 0 };
  return {
    calls,
    runtime: {
      logDetail: () => {},
      sites: async () => [{ id: 'acme', org, privateValues: { codeRoot: '/srv/work/acme', stateDir: '/srv/foliwake/state/acme', words: [BUCKET, SECRET, null] } }],
      openStatusReader: async () => {
        calls.opened += 1;
        return { status: async () => status(), previewVersion, close: () => (calls.closed += 1) };
      },
    },
  };
}

/** The CoreError of a call that must fail. */
export async function coreErrorOf(promise) {
  const failure = await promise.then(
    () => assert.fail('expected a failure'),
    (error) => error,
  );
  assert.ok(failure.coreError, String(failure));
  return failure;
}

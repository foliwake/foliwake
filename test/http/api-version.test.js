// `GET /api/version`, the client header and a procedure the server does not have.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createRemoteCaller } from '@foliwake/cli';
import { CORE_API, contractDigest, procedureManifest } from '../../dist/core/contract.js';
import { engineIdentity } from '../../dist/shared/engine-identity.js';
import { fakeRuntime } from '../core/helpers.js';
import { OWNER, keyFor, startTestApi } from './helpers.js';

describe('/api/version and X-Foliwake-Cli', () => {
  let t;
  let key;
  const logs = [];
  before(async () => {
    const { runtime } = fakeRuntime({ org: 'acme-org' });
    runtime.logDetail = (line) => logs.push(line);
    t = await startTestApi({
      runtime,
      setup: (accounts) => {
        accounts.store.ensureOrganization('acme-org', 'Acme');
        accounts.store.setMembership('acme-org', accounts.store.accountByEmail(OWNER).id, { role: 'admin' });
      },
    });
    key = await keyFor(t);
  });
  after(() => t.close());

  const versionWith = async (authorization) => {
    const response = await fetch(`${t.base}/api/version`, { headers: authorization ? { authorization } : {} });
    return { status: response.status, body: await response.json() };
  };

  test('only a valid key learns which engine it is; whoever has a wrong one is a stranger', async () => {
    const { version, build } = engineIdentity();
    const stranger = { api: CORE_API, engine: '0.0.0', build, contract: contractDigest() };
    assert.notEqual(version, '0.0.0');
    assert.deepEqual(await versionWith(null), { status: 200, body: stranger });
    for (const wrong of ['Bearer fwk_wrong', 'Bearer fwci_wrong', 'Bearer ', 'Basic b3duZXI6eA==']) {
      assert.deepEqual(await versionWith(wrong), { status: 200, body: stranger }, wrong);
    }
    assert.deepEqual(await versionWith(`Bearer ${key}`), { status: 200, body: { ...stranger, engine: version } });
  });

  test('answers the API version, the engine and the contract digest without a sign-in', async () => {
    const response = await fetch(`${t.base}/api/version`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.api, CORE_API);
    assert.equal(body.contract, contractDigest());
    assert.equal(body.engine, '0.0.0');
    assert.deepEqual(Object.keys(body), ['api', 'engine', 'build', 'contract']);
    assert.equal((await fetch(`${t.base}/api/version`, { method: 'POST' })).status, 405);
  });

  test('logs each client named in X-Foliwake-Cli once', async () => {
    const options = { origin: t.base, token: key, manifest: procedureManifest(), client: '@foliwake/cli/9.9.9' };
    const core = createRemoteCaller(options);
    await core.whoami();
    await core.whoami();
    assert.equal(logs.filter((line) => line === 'rpc: first request from @foliwake/cli/9.9.9').length, 1);
  });

  test('a procedure this server lacks: PROCEDURE_UNKNOWN, logged with its client', async () => {
    const manifest = { ...procedureManifest(), 'sites.future': 'query' };
    const core = createRemoteCaller({ origin: t.base, token: key, manifest, client: '@foliwake/cli/9.9.9' });
    const failure = await core.sites.future({ site: 'acme' }).catch((error) => error);
    assert.equal(failure.coreError.code, 'PROCEDURE_UNKNOWN');
    assert.equal(failure.coreError.category, 'not_found');
    assert.match(failure.coreError.message, /sites\.future/);
    assert.ok(logs.some((line) => /sites\.future: no such procedure \(client @foliwake\/cli\/9\.9\.9\)/.test(line)));
  });

  test('a procedure missing from the manifest is refused before any request', async () => {
    const core = createRemoteCaller({ origin: t.base, token: key, manifest: {}, client: 'test/1' });
    await assert.rejects(() => core.whoami(), /core has no procedure whoami/);
  });
});

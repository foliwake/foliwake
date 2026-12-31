// Who may read and decide about the old operations of a site, asked of a real `foliwake admin` with real accounts: the
// session, the authority over the installation, the CSRF header and the origin, and an account that loses its right
// while its decision is carried out.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

import { DUE, filledSite, holdSite, records, removedIds } from '../operations/detail-apply-site.js';
import { OWNER, request, signIn, startAdmin, waitFor } from './helpers.js';

const T = { timeout: 90_000 };
const DETAILS = '/api/sites/docs/operation-details';
const ORG_ADMIN = 'org-admin@example.com';
const SECOND_OWNER = 'second-owner@example.com';

let root;
let site;
let admin;
let accounts;
before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-details-guards-'));
});
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(async () => {
  const filled = await filledSite(root);
  site = filled.site;
  admin = await startAdmin(filled.file);
  await admin.signInLink(); // makes the owner
  accounts = (await admin.openAuth()).accounts;
});
afterEach(() => admin?.stop());

const assertUntouched = () => assert.deepEqual([records(site), removedIds(site)], [{ approvals: [], runs: [] }, []]);

/** A choice about the numbers as they are now. */
async function choiceOf(client, choice = 'remove') {
  const { status, json, text } = await client.post(`${DETAILS}/numbers`, {});
  assert.equal(status, 200, text);
  return { choice, seen: json.seen, scannedAt: json.report.scannedAt };
}

const decisionNow = async (client) => (await client.get(DETAILS)).json.decision;

describe('who may ask', T, () => {
  test('only an account with authority over the installation: not an admin of the organisation', async () => {
    const owner = await signIn(admin);
    const choice = await choiceOf(owner);
    const account = accounts.store.createAccount({ email: ORG_ADMIN });
    accounts.store.setMembership('default', account.id, { role: 'admin', live: true });
    const orgAdmin = await signIn(admin, ORG_ADMIN);
    for (const [method, address, body] of [
      ['GET', DETAILS, undefined],
      ['POST', `${DETAILS}/numbers`, {}],
      ['POST', `${DETAILS}/decision`, choice],
    ]) {
      const refused = method === 'GET' ? await orgAdmin.get(address) : await orgAdmin.post(address, body);
      assert.deepEqual([refused.status, refused.json.error.code], [403, 'INSTALLATION_REQUIRED'], address);
      const signedOut = await request(admin, { method, path: address, body, headers: { Origin: admin.origin } });
      assert.equal(signedOut.status, 401, address);
    }
    assertUntouched();
  });

  test('numbers and decisions need the CSRF header and the own origin; a link starts neither', async () => {
    const owner = await signIn(admin);
    const choice = await choiceOf(owner);
    for (const [address, body] of [
      [`${DETAILS}/numbers`, {}],
      [`${DETAILS}/decision`, choice],
    ]) {
      const send = (headers) =>
        request(admin, { method: 'POST', path: address, body, headers: { Cookie: owner.cookie, ...headers } });
      const noHeader = await send({ Origin: admin.origin });
      assert.deepEqual([noHeader.status, noHeader.json.error.code], [403, 'CSRF'], address);
      const foreign = await send({ Origin: 'http://evil.example', 'X-Foliwake-CSRF': owner.csrf });
      assert.deepEqual([foreign.status, foreign.json.error.code], [403, 'ORIGIN_REJECTED'], address);
      assert.equal((await owner.get(address)).status, 404, address);
    }
    assertUntouched();
  });
});

describe('a decision that is carried out', T, () => {
  test('an account that loses its right meanwhile approves nothing', async () => {
    const second = accounts.store.createAccount({ email: SECOND_OWNER, installationAdmin: true });
    const watcher = await signIn(admin, OWNER);
    const client = await signIn(admin, SECOND_OWNER);
    const choice = await choiceOf(client);
    const release = holdSite(site);
    const deciding = client.post(`${DETAILS}/decision`, choice);
    await waitFor(async () => (await decisionNow(watcher))?.step === 'asked', 'the decision is carried out');
    accounts.store.disableAccount(second.id);
    release();
    const refused = await deciding;
    assert.deepEqual([refused.status, refused.json.error.code], [403, 'OPERATION_DETAILS_NOT_ALLOWED']);
    const { step, end } = await decisionNow(watcher);
    assert.deepEqual([step, end.isApproved], ['ended', false]);
    assertUntouched();
  });

  test('until the approval everybody sees that it runs, and nothing else begins; then the lists go', async () => {
    const owner = await signIn(admin);
    const choice = await choiceOf(owner);
    const release = holdSite(site);
    const deciding = owner.post(`${DETAILS}/decision`, choice);
    const other = await signIn(admin);
    await waitFor(async () => (await decisionNow(other))?.step === 'asked', 'the decision is carried out');
    assertUntouched();
    for (const [address, body] of [
      ['numbers', {}],
      ['decision', { ...choice, choice: 'keep' }],
    ]) {
      const busy = await other.post(`${DETAILS}/${address}`, body);
      assert.deepEqual([busy.status, busy.json.error.code], [409, 'OPERATION_DETAILS_BUSY'], address);
    }
    release();
    assert.deepEqual((await deciding).json, { approved: true });
    await waitFor(async () => (await decisionNow(other)).step === 'ended', 'the removal has ended', 20_000);
    assert.deepEqual(records(site).approvals, [['docs', '90']]);
    for (const id of DUE) assert.ok(removedIds(site).includes(id), id);
  });

  test('several readings at once have the same answer, and the next decision is about it', async () => {
    const owner = await signIn(admin);
    const [first, ...others] = await Promise.all([1, 2, 3].map(() => choiceOf(owner, 'keep')));
    for (const other of others) assert.deepEqual(other, first);
    assert.equal((await owner.post(`${DETAILS}/decision`, first)).status, 200);
    await waitFor(async () => (await decisionNow(owner)).step === 'ended', 'the decision has ended');
    assert.deepEqual([records(site).approvals, removedIds(site)], [[['docs', 'forever']], []]);
  });
});

// Who may read and decide about the old operations of a site, asked of a real `foliwake admin` with real accounts: the
// session, the authority over the installation, the CSRF header and the origin, and an account that loses its right
// while its decision is carried out.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

import { DUE, filledSite, holdSite, records, removedIds, withDatabase } from '../operations/detail-apply-site.js';
import { addCore } from '../operations/detail-removal-site.js';
import { OWNER, request, signIn, startAdmin, waitFor } from './helpers.js';

const T = { timeout: 90_000 };
const DETAILS = '/api/sites/docs/operation-details';
const ORG_ADMIN = 'org-admin@example.com';
const SECOND_OWNER = 'second-owner@example.com';

let root;
let site;
let file;
let admin;
let accounts;
before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-details-guards-'));
});
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(async () => {
  const filled = await filledSite(root);
  ({ site, file } = filled);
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
  return { id: json.id, choice };
}

const outcomeOf = async (client, { id, choice }) =>
  (await client.get(`${DETAILS}/decisions/${id}/${choice}`)).json.decision;

async function assertUnknown(client, choice) {
  const { status, json } = await client.post(`${DETAILS}/decision`, choice);
  assert.deepEqual([status, json.error.code], [409, 'OPERATION_DETAILS_UNKNOWN']);
  assert.match(json.error.message, /not known whether .* read the numbers again/);
}

/** Gives or takes the authority over the installation, as an owner can at the server. */
async function setAuthority(account, isOwner) {
  const db = new DatabaseSync((await admin.openAuth()).accountsFile);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE accounts SET installation_admin = ? WHERE id = ?').run(Number(isOwner), account);
  } finally {
    db.close();
  }
}

/** Signed in as the owner again, after `meanwhile` happened to the stopped server. */
async function restarted(meanwhile = () => {}) {
  await admin.stop();
  meanwhile();
  admin = await startAdmin(file);
  return signIn(admin);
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
      ['GET', `${DETAILS}/decisions/${choice.id}/remove`, undefined],
      ['POST', `${DETAILS}/numbers`, {}],
      ['POST', `${DETAILS}/decision`, choice],
    ]) {
      const refused = method === 'GET' ? await orgAdmin.get(address) : await orgAdmin.post(address, body);
      assert.deepEqual([refused.status, refused.json.error.code], [403, 'INSTALLATION_REQUIRED'], address);
      const signedOut = await request(admin, { method, path: address, body, headers: { Origin: admin.origin } });
      assert.equal(signedOut.status, 401, address);
    }
    assertUntouched();
    // None of them used up the ID of the owner.
    assert.equal((await owner.post(`${DETAILS}/decision`, choice)).status, 200);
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
    assert.equal((await owner.post(`${DETAILS}/decision`, choice)).status, 200); // its ID was not used up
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
    const other = await signIn(admin);
    const otherChoice = await choiceOf(other, 'keep');
    const release = holdSite(site);
    const deciding = owner.post(`${DETAILS}/decision`, choice);
    await waitFor(async () => (await decisionNow(other))?.step === 'asked', 'the decision is carried out');
    assertUntouched();
    for (const [address, body] of [
      ['numbers', {}],
      ['decision', otherChoice],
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

  test('a decision that was approved, sent again after a restart: its outcome, and nothing is done again', async () => {
    const owner = await signIn(admin);
    const choice = await choiceOf(owner, 'keep');
    assert.equal((await owner.post(`${DETAILS}/decision`, choice)).status, 200);
    await waitFor(async () => (await decisionNow(owner)).step === 'ended', 'the decision has ended');
    withDatabase(site, (db) => db.exec("UPDATE operation_retention SET keep_days = '90'")); // somebody decided since
    const again = await restarted();
    assert.equal(await decisionNow(again), null);
    const { step, end } = await outcomeOf(again, choice);
    assert.deepEqual([step, end.isApproved], ['ended', true]);
    assert.deepEqual((await again.post(`${DETAILS}/decision`, choice)).json, { approved: true });
    await assertUnknown(again, { ...choice, choice: 'remove' });
    assert.deepEqual([records(site).approvals, removedIds(site)], [[['docs', '90']], []]);
  });

  test('a removal that was refused, sent again after a restart, when nothing is in its way: nothing goes', async () => {
    const owner = await signIn(admin);
    const choice = await choiceOf(owner);
    withDatabase(site, (db) => addCore(db, { id: 'co_now', state: 'running' }));
    assert.equal((await owner.post(`${DETAILS}/decision`, choice)).status, 409);
    withDatabase(site, (db) => db.exec("DELETE FROM core_operations WHERE id = 'co_now'"));
    const refused = await owner.post(`${DETAILS}/decision`, choice);
    assert.match(refused.json.error.message, /operation co_now: sync is not finished/);
    const again = await restarted();
    await assertUnknown(again, choice);
    assert.equal(await outcomeOf(again, choice), null);
    assertUntouched();
  });

  test('refused by the router, and sent again when that is mended: nothing goes', async () => {
    const watcher = await signIn(admin);
    const second = accounts.store.createAccount({ email: SECOND_OWNER, installationAdmin: true });
    accounts.store.setMembership('default', second.id, { role: 'admin', live: true });
    const client = await signIn(admin, SECOND_OWNER);
    const [withoutRight, unresolved] = [await choiceOf(client), await choiceOf(client)];
    await setAuthority(second.id, false);
    const refusedBy = async (choice, status, code) => {
      const { status: found, json } = await client.post(`${DETAILS}/decision`, choice);
      assert.deepEqual([found, json.error.code], [status, code]);
    };
    await refusedBy(withoutRight, 403, 'INSTALLATION_REQUIRED');
    await setAuthority(second.id, true);
    const config = readFileSync(file, 'utf8');
    const { sites, ...rest } = JSON.parse(config);
    writeFileSync(file, JSON.stringify({ ...rest, sites: [{ ...sites[0], stateDir: 7 }] }));
    await refusedBy(unresolved, 422, 'SITE_UNRESOLVED');
    writeFileSync(file, config);
    await refusedBy(withoutRight, 403, 'INSTALLATION_REQUIRED');
    await refusedBy(unresolved, 422, 'SITE_UNRESOLVED');
    assert.equal((await watcher.get(DETAILS)).status, 200);
    assertUntouched();
  });

  test('a backup from before the approval is restored: the outcome is not known, nothing is done again', async () => {
    const owner = await signIn(admin);
    const backup = path.join(root, 'backup.sqlite');
    withDatabase(site, (db) => db.prepare('VACUUM INTO ?').run(backup));
    const choice = await choiceOf(owner, 'keep');
    assert.equal((await owner.post(`${DETAILS}/decision`, choice)).status, 200);
    await waitFor(async () => (await decisionNow(owner)).step === 'ended', 'the decision has ended');
    const again = await restarted(() => {
      for (const end of ['', '-wal', '-shm']) rmSync(`${site.dbPath}${end}`, { force: true });
      copyFileSync(backup, site.dbPath);
    });
    await assertUnknown(again, choice);
    assertUntouched();
  });

  test('two servers at once: the other one begins nothing, and knows the outcome once it is written', async () => {
    const owner = await signIn(admin);
    const choice = await choiceOf(owner);
    const second = await startAdmin(file);
    try {
      const there = await signIn(second);
      const release = holdSite(site);
      const deciding = owner.post(`${DETAILS}/decision`, choice);
      await waitFor(async () => (await decisionNow(owner))?.step === 'asked', 'the decision is carried out');
      await assertUnknown(there, choice);
      assertUntouched();
      release();
      assert.equal((await deciding).status, 200);
      assert.equal((await there.post(`${DETAILS}/decision`, choice)).status, 200);
      await waitFor(async () => (await decisionNow(owner)).step === 'ended', 'the removal has ended', 20_000);
      assert.equal(records(site).runs.length, 1);
    } finally {
      await second.stop();
    }
  });

  test('a submission that arrives late, after another decision: refused, and the other one holds', async () => {
    const owner = await signIn(admin);
    const [late, keep] = [await choiceOf(owner), await choiceOf(owner, 'keep')];
    assert.equal(await outcomeOf(owner, late), null);
    assert.equal((await owner.post(`${DETAILS}/decision`, keep)).status, 200);
    await waitFor(async () => (await decisionNow(owner)).step === 'ended', 'the decision has ended');
    const refused = await owner.post(`${DETAILS}/decision`, late);
    assert.deepEqual([refused.status, refused.json.error.code], [409, 'OPERATION_DETAILS_CHANGED']);
    assert.deepEqual([records(site).approvals, removedIds(site)], [[['docs', 'forever']], []]);
  });

  test('several readings at once: each has an ID that a decision can be about', async () => {
    const owner = await signIn(admin);
    const [first, ...others] = await Promise.all([1, 2, 3].map(() => choiceOf(owner, 'keep')));
    assert.equal(new Set([first, ...others].map(({ id }) => id)).size, 3);
    assert.equal((await owner.post(`${DETAILS}/decision`, first)).status, 200);
    await waitFor(async () => (await decisionNow(owner)).step === 'ended', 'the decision has ended');
    assert.deepEqual([records(site).approvals, removedIds(site)], [[['docs', 'forever']], []]);
  });
});

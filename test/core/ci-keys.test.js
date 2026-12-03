// CI keys (src/http/ci-keys.ts) and their role (src/core/permissions.ts): least privilege, a hash at rest,
// usable until it expires or is revoked.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { ACTIONS, roleAllows } from '../../dist/core/permissions.js';
import { CI_KEY_PREFIX, CiKeyStore, ciGrantOf } from '../../dist/http/ci-keys.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-ci-keys-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('the ci role: read, prepare and release code, branch previews; nothing else', () => {
  const allowed = Object.keys(ACTIONS).filter((action) => roleAllows('ci', false, action));
  assert.deepEqual(allowed.sort(), ['branches.write', 'code.prepare', 'code.release', 'read']);
});

test('a key: shown once, kept as a hash, scoped to its organisation and sites, revocable', () => {
  const file = path.join(dir, 'accounts.sqlite');
  const store = new CiKeyStore(file);
  try {
    const by = 'account:acc_1';
    const input = { org: 'acme', sites: ['b', 'a', 'a'], label: 'pipeline', by, now: 1000, expiresInDays: 365 };
    const { key, record } = store.create(input);
    assert.ok(key.startsWith(CI_KEY_PREFIX));
    assert.deepEqual(record.sites, ['a', 'b']);
    assert.ok(!readFileSync(file).includes(key.slice(CI_KEY_PREFIX.length)), 'the key is not in the database');
    assert.deepEqual(ciGrantOf(store.usable(key, 2000)), {
      principal: `ci:${record.id}`,
      installation: false,
      memberships: [{ org: 'acme', role: 'ci', live: false, sites: ['a', 'b'] }],
    });
    assert.equal(store.byId(record.id).lastUsedAt, 2000);
    assert.equal(store.usable('fwci_not-a-key', 2000), null);
    assert.equal(store.usable('fwk_other-kind', 2000), null);
    assert.deepEqual(store.activeOf(['acme']).map((k) => k.id), [record.id]);
    assert.deepEqual(store.activeOf(['other']), []);
    assert.equal(store.revoke(record.id, 3000), true);
    assert.equal(store.revoke(record.id, 3000), false, 'once');
    assert.equal(store.usable(key, 4000), null, 'revoked: no grant');
    assert.deepEqual(store.activeOf(['acme']), []);
  } finally {
    store.close();
  }
});

const DAY_MS = 24 * 60 * 60 * 1000;

test('a key works until its expiry; a key made before keys expired keeps working without one', async () => {
  const file = path.join(dir, 'legacy.sqlite');
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE ci_keys (id TEXT PRIMARY KEY, org TEXT NOT NULL, sites TEXT NOT NULL, label TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, last_used_at INTEGER,
    revoked_at INTEGER)`);
  old.close();
  const store = new CiKeyStore(file);
  try {
    const by = 'account:acc_1';
    const legacy = store.create({ org: 'acme', sites: ['a'], label: 'old', by, now: 0, expiresInDays: 1 });
    const db = new DatabaseSync(file);
    db.prepare('UPDATE ci_keys SET expires_at = NULL WHERE id = ?').run(legacy.record.id);
    db.close();
    assert.equal(store.byId(legacy.record.id).expiresAt, null);
    assert.ok(store.usable(legacy.key, 1000 * DAY_MS), 'no expiry: it keeps working');

    const input = { org: 'acme', sites: ['a'], label: 'new', by, now: 1000, expiresInDays: 10 };
    const { key, record } = store.create(input);
    assert.equal(record.expiresAt, 1000 + 10 * DAY_MS);
    assert.ok(store.usable(key, record.expiresAt - 1));
    assert.equal(store.usable(key, record.expiresAt), null, 'expired: no grant');
    assert.equal(store.expired(key, record.expiresAt), true);
    assert.equal(store.expired(legacy.key, record.expiresAt), false);
    assert.equal(store.expired('fwci_not-a-key', record.expiresAt), false);
  } finally {
    store.close();
  }
});

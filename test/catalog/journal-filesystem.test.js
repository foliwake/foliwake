// The catalog journal on the filesystem store (one SQLite database per root): the conformance suite with two
// clients on one root, the store's own injected faults (a failed COMMIT, a lost reply after it), a write lock held
// past the busy timeout ("not applied"), and a database copied to another path. Processes: journal-processes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';

import { StoreError } from '@foliwake/versioned-repository/store';
import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { defineJournalConformance } from './journal-conformance.js';
import { defineJournalEdges } from './journal-edges.js';
import { ENTRY_KEY, addPicture, catalogOf, createPicture, freshScope, request } from './journal-helpers.js';

const T = { timeout: 120_000 };
const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-catalog-fs-'));
const open = [];
let n = 0;
const freshRoot = () => path.join(base, `root-${++n}`);

function openStore(options) {
  const store = createFilesystemStore(options);
  open.push(store);
  return store;
}

after(() => {
  for (const store of open) {
    try {
      store.close();
    } catch {
      // closed by its test
    }
  }
  rmSync(base, { recursive: true, force: true });
});

describe('catalog journal on the filesystem store', () => {
  const fresh = () => {
    const root = freshRoot();
    return { store: openStore({ root }), second: openStore({ root }) };
  };
  defineJournalConformance(fresh);
  defineJournalEdges(fresh);
});

/** A journal with one picture on a fresh root. */
async function pictureOn(store) {
  const scope = freshScope();
  const create = createPicture(scope, 'signals/arm-left');
  await catalogOf(store, scope).commit(request([create]));
  return { scope, item: create.item };
}

describe('catalog journal: faults of the filesystem store', () => {
  for (const when of ['commit', 'after']) {
    test(
      `an ambiguous outcome at ${when === 'commit' ? 'COMMIT' : 'the reply after COMMIT'}: one entry`,
      T,
      async () => {
        const store = openStore({ root: freshRoot() });
        const { scope, item } = await pictureOn(store);
        store.injectFault({ op: 'putCreateOnly', key: ENTRY_KEY, when, times: 1 });
        const answer = await catalogOf(store, scope).commit(request([addPicture(item, 1)]));
        assert.deepEqual(answer, { result: 'applied', seq: 3 });
        const { state } = await catalogOf(store, scope).read();
        assert.equal(state.seq, 3);
        assert.equal(state.items[item].versions.length, 2);
      },
    );
  }

  test(
    'a write lock held past the busy timeout: nothing applied, and the same request applies once later',
    T,
    async () => {
      const root = freshRoot();
      const store = openStore({ root, busyTimeoutMs: 200 });
      const { scope, item } = await pictureOn(store);
      const same = request([addPicture(item, 1)]);
      const holder = new DatabaseSync(path.join(root, DATABASE_FILE));
      holder.exec('BEGIN IMMEDIATE');
      const budgets = { commitMs: 1_500, reserveMs: 500 };
      try {
        await assert.rejects(catalogOf(store, scope, { budgets }).commit(same), (error) => {
          assert.equal(error.code, 'CATALOG_BUSY');
          assert.equal(error.details.submitted, false, 'every write was certainly not applied');
          return true;
        });
      } finally {
        holder.exec('ROLLBACK');
        holder.close();
      }
      assert.equal((await catalogOf(store, scope).read()).state.seq, 2, 'nothing was written');
      assert.deepEqual(await catalogOf(store, scope).commit(same), { result: 'applied', seq: 3 });
      assert.deepEqual(await catalogOf(store, scope).commit(same), { result: 'applied', seq: 3 }, 'answered again');
    },
  );

  test('a database copied to another path is refused: a copy is never a second journal', T, async () => {
    const root = freshRoot();
    const store = openStore({ root });
    await pictureOn(store);
    store.close();
    const copy = freshRoot();
    mkdirSync(copy, { mode: 0o700 });
    copyFileSync(path.join(root, DATABASE_FILE), path.join(copy, DATABASE_FILE));
    chmodSync(path.join(copy, DATABASE_FILE), 0o600);
    assert.throws(() => createFilesystemStore({ root: copy }), {
      name: 'FilesystemStoreError',
      problem: 'root_mismatch',
    });
  });
});

// Which runs of a storage move the media catalog guard refuses (docs/contracts/media-catalog.md §2.4): a move whose
// switch could still happen, when the site's current storage holds a catalog; never a move whose switch already
// happened, as the site itself shows it (its state binding fenced, its entry committed), whether or not the move row
// recorded that checkpoint, and whatever state the row is in (a sweep that failed after the switch leaves `failed`).
// The guard is what an idempotent retry of the move's request and a resume both run. No SeaweedFS: the current
// storage is a local folder.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, test } from 'node:test';

import { GENESIS_KEY } from '../../dist/catalog/index.js';
import { refuseCatalogBeforeSwitch } from '../../dist/core/sites/storage/catalog-guard.js';
import { stateBindingPath, stateBindingRecord } from '../../dist/sites/binding-records.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';

const FROM = 'file:from';
const TO = 'file:to';
let base;

before(() => {
  base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-move-guard-'));
});
after(() => {
  closeLocalStores();
  rmSync(base, { recursive: true, force: true });
});

/** A site whose current storage (a local folder) holds genesis: a catalog, as a move sees it. */
async function siteWithCatalog(name) {
  const endpoint = pathToFileURL(path.join(base, name, 'stores')).href;
  const store = { endpoint, bucket: 'from', region: '', accessKeyId: '', secretAccessKey: '' };
  const opened = openStore(store);
  await ensureBucket(opened);
  const genesis = Buffer.from('{"schema":"catalog-genesis/1"}');
  assert.equal((await opened.putCreateOnly(GENESIS_KEY, genesis)).status, 'created');
  return { id: name, store, storageTarget: FROM };
}

/** The site's state folder, its binding naming `bound` (or none), and what its entry names now. */
function runtimeOf(name, { entry, bound }) {
  const stateDir = path.join(base, name, 'state');
  mkdirSync(stateDir, { recursive: true });
  if (bound !== null) {
    const record = stateBindingRecord({ site: name, storageTarget: bound, createdAt: new Date().toISOString() });
    writeFileSync(stateBindingPath(stateDir), JSON.stringify(record));
  }
  return { siteSettings: async () => ({ id: name, stateDir, storageTarget: entry }) };
}

/** The rows: the move row's state and checkpoints, what the site shows, and whether the guard refuses. */
const ROWS = [
  { name: 'stopped before its switch', state: 'stopped', entry: FROM, bound: null, refused: true },
  { name: 'failed before its switch', state: 'failed', entry: FROM, bound: FROM, refused: true },
  { name: 'failed in its sweep, after its switch', state: 'failed', fencedAt: 'x', committedAt: 'x', refused: false },
  { name: 'stopped after the site entry was committed, unrecorded', state: 'failed', entry: TO, refused: false },
  { name: 'stopped after its fence, unrecorded', state: 'failed', entry: FROM, bound: TO, refused: false },
  { name: 'stopped after its fence, recorded', state: 'failed', fencedAt: 'x', entry: FROM, refused: false },
];

describe('the catalog guard of a storage move goes by the switch facts of the site', () => {
  for (const [index, row] of ROWS.entries()) {
    test(row.name, async () => {
      const name = `site${index}`;
      const current = await siteWithCatalog(name);
      const runtime = runtimeOf(name, { entry: row.entry ?? TO, bound: row.bound ?? null });
      const run = {
        id: `move${index}`,
        site: name,
        toTarget: TO,
        state: row.state,
        fencedAt: row.fencedAt ?? null,
        committedAt: row.committedAt ?? null,
      };
      const refusal = await refuseCatalogBeforeSwitch(runtime, current, run).then(
        () => null,
        (error) => error,
      );
      const code = refusal?.coreError?.code ?? refusal?.code;
      if (row.refused) assert.equal(code, 'STORAGE_MOVE_CATALOG', refusal?.message);
      else assert.equal(refusal, null, refusal?.message);
    });
  }
});

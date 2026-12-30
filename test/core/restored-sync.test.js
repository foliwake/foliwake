// A sync asked for again by several processes at once, on a site whose state was just restored from a backup of an
// older version: through core, as the command line asks. Every process gets the operation of the first request.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { openedTogether } from '../shared/opened-together.js';
import { pagesSite } from './pages-site.js';

const T = { timeout: 180_000 };
const COPIES = 12;
const LATER_COLUMNS = [
  ['storage_moves', 'pause_publishing'],
  ['storage_moves', 'last_operation'],
  ['storage_moves', 'previous_state'],
  ['storage_moves', 'drain_until'],
  ['core_operations', 'trace_id'],
  ['core_operations', 'details_removed_at'],
  ['operations', 'details_removed_at'],
];

let root;
let site;
let first;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-restored-sync-'));
  site = await pagesSite({ count: 1, store: { endpoint: `file://${root}/storage` } });
  first = site.ok(await site.wait(await site.core.sources.sync(request())), 'sync');
}, T);
after(async () => {
  await site?.close();
  await rm(root, { recursive: true, force: true });
});

const request = () => ({ site: site.site, target: { all: true }, idempotencyKey: 'sync-again-1' });

/** The folder of the installation as a restore leaves it, with a state database of an older version. */
async function restored(name) {
  const dir = path.join(root, name);
  await cp(site.dir, dir, { recursive: true, verbatimSymlinks: true });
  const dbPath = path.join(dir, 'state', site.site, 'publisher.sqlite');
  for (const side of ['', '-wal', '-shm']) await rm(`${dbPath}${side}`, { force: true });
  const now = new DatabaseSync(site.dbPath, { readOnly: true });
  now.prepare('VACUUM INTO ?').run(dbPath);
  now.close();
  const old = new DatabaseSync(dbPath);
  old.exec('DROP INDEX storage_moves_previous');
  for (const [table, column] of LATER_COLUMNS) old.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  old.close();
  const configFile = path.join(dir, 'foliwake.config.json');
  const config = await readFile(configFile, 'utf8');
  await writeFile(configFile, config.replaceAll(site.dir, dir));
  return configFile;
}

test('a retry of a sync answers the first one in every process', T, async () => {
  const places = [];
  for (let i = 0; i < COPIES; i += 1) places.push(JSON.stringify([await restored(`copy-${i}`), request()]));
  const opened = async (load) => {
    const { createCliRuntime } = await load('cli/core-runtime.js');
    const { closeCore, createOperatorCaller } = await load('core/index.js');
    return async (place) => {
      const [configFile, input] = JSON.parse(place);
      const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
      try {
        const details = [];
        runtime.logDetail = (text) => details.push(text);
        const answer = await createOperatorCaller(runtime)
          .sources.sync(input)
          .catch((error) => ({ id: `${error.message} ${details.join(' ')}` }));
        return answer.id;
      } finally {
        await closeCore(runtime);
      }
    };
  };
  assert.deepEqual([...new Set(await openedTogether(opened, places))], [first.id]);
});

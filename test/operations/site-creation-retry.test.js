// A creation of a site that was stopped while it claimed its folders can be asked for again
// (src/operations/site-creation.ts claimFolders); whatever else is in the state folder refuses it, and stays.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { claimFolders, readCreation, releaseFolders } from '../../dist/operations/site-creation.js';

const STOPPED = 'creation.json.0a1b2c3d.tmp';
const root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-creation-retry-'));
after(() => rmSync(root, { recursive: true, force: true }));

/** The folders of a new site, with these files in its state folder. */
function foldersWith(files = {}) {
  const dir = mkdtempSync(path.join(root, 'site-'));
  const folders = { stateDir: path.join(dir, 'state'), codeRoot: path.join(dir, 'code') };
  mkdirSync(folders.stateDir);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(folders.stateDir, name), text);
  return folders;
}

test('stopped in the middle of writing its mark: the same request goes on, and nothing is left over', async () => {
  for (const text of ['', '{"schema":"site-cre']) {
    const folders = foldersWith({ [STOPPED]: text });
    const claim = await claimFolders(folders, 'entry');
    assert.deepEqual(readdirSync(folders.stateDir), ['creation.json']);
    assert.equal((await readCreation(folders.stateDir)).claim, claim);
    await releaseFolders(folders, claim);
    assert.deepEqual(readdirSync(path.dirname(folders.stateDir)), []);
  }
});

test('stopped while it wrote the mark again beside its first one', async () => {
  const folders = foldersWith();
  await claimFolders(folders, 'entry');
  writeFileSync(path.join(folders.stateDir, STOPPED), '');
  await claimFolders(folders, 'entry');
  assert.deepEqual(readdirSync(folders.stateDir), ['creation.json']);
});

test('the mark of another entry, or anything else, refuses the creation and stays, the stopped write too', async () => {
  const refused = async (folders) => {
    const before = readdirSync(folders.stateDir);
    await assert.rejects(claimFolders(folders, 'entry'), { code: 'SITE_STATE_EXISTS' });
    assert.deepEqual(readdirSync(folders.stateDir), before);
  };
  const other = foldersWith();
  await claimFolders(other, 'another entry');
  writeFileSync(path.join(other.stateDir, STOPPED), '');
  await refused(other);
  for (const name of ['publisher.sqlite', 'creation.json.tmp', 'site-binding.json.0a1b2c3d.tmp']) {
    await refused(foldersWith({ [STOPPED]: '', [name]: '' }));
  }
});

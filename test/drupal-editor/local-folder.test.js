// A site with a Drupal connection and a local folder beside it: when the folder cannot be read, the command's
// answer over the integration API says which source it is, and never where the folder is.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { A, createHarness, skipReason } from './harness.js';

const PRIVATE_WORDS = /Acme|secret pages/;
const PAGE = '---\nid: note\npath: /o/note\ntitle: Note\n---\n\n# Note\n';
const skip = skipReason || (process.getuid?.() === 0 && 'root reads every folder');

describe('a local folder beside a Drupal connection', { skip, timeout: 180_000 }, () => {
  let h;
  let root;
  let folder;
  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-local-beside-'));
    folder = path.join(root, 'Client Acme secret pages');
    await mkdir(path.join(folder, 'part'), { recursive: true });
    await writeFile(path.join(folder, 'part', 'note.md'), PAGE);
    const localSource = { id: 'other', plugin: 'local-markdown', owns: ['/o'], settings: { root: folder } };
    h = await createHarness({ localSource });
  });
  after(async () => {
    await h?.close();
    await rm(root, { recursive: true, force: true });
  });

  async function assertRefused() {
    const command = await h.update([A]);
    assert.equal(command.state, 'failed', JSON.stringify(command));
    assert.equal(command.error.code, 'SOURCE_FOLDER_MISSING');
    assert.match(command.error.message, /source "other"/);
    assert.doesNotMatch(JSON.stringify(command), PRIVATE_WORDS);
  }

  test('a part of the folder that cannot be read while it is copied', async () => {
    const part = path.join(folder, 'part');
    await chmod(part, 0o000);
    try {
      await assertRefused();
    } finally {
      await chmod(part, 0o700);
    }
  });

  test('the folder is gone; once it is back the command succeeds', async () => {
    await rename(folder, `${folder} moved`);
    try {
      await assertRefused();
    } finally {
      await rename(`${folder} moved`, folder);
    }
    const command = await h.update([A]);
    assert.equal(command.state, 'preview-ready', JSON.stringify(command.error));
  });
});

// P4M-01: repository binding of a site's code checkout.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { normalizeRepository, redactRemote, verifyRepositoryBinding } from '../../dist/sites/repository.js';

const git = (cwd, ...args) => promisify(execFile)('git', args, { cwd });

test('equivalent SSH and HTTPS forms normalize to one identity', () => {
  for (const url of [
    'https://github.com/Example/Site-Frontend.git',
    'https://github.com/Example/Site-Frontend',
    'git@github.com:Example/Site-Frontend.git',
    'ssh://git@github.com/Example/Site-Frontend.git',
    'https://token:x-oauth@GitHub.com/Example/Site-Frontend.git/',
  ]) {
    assert.equal(normalizeRepository(url), 'github.com/Example/Site-Frontend', url);
  }
  assert.notEqual(normalizeRepository('https://github.com/example/other'), normalizeRepository('https://github.com/example/site'));
  assert.equal(normalizeRepository('not a url'), null);
  assert.equal(normalizeRepository('git@github.com:a/../b'), null);
  assert.equal(redactRemote('https://user:secret@github.com/x/y.git'), 'https://github.com/x/y.git');
});

test('a checkout must match its configured repository; local-only binds to the root path', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-repo-'));
  try {
    const root = path.join(dir, 'frontend');
    await mkdir(root);
    await git(root, 'init', '-q');
    assert.deepEqual((await verifyRepositoryBinding({ codeRoot: root, repository: null })).mode, 'local');
    await assert.rejects(verifyRepositoryBinding({ codeRoot: root, repository: 'https://github.com/example/site' }), { code: 'CODE_REPOSITORY_MISMATCH' });
    await git(root, 'remote', 'add', 'origin', 'git@github.com:example/site.git');
    assert.deepEqual(await verifyRepositoryBinding({ codeRoot: root, repository: 'https://github.com/example/site' }), { mode: 'remote', identity: 'github.com/example/site' });
    const error = await verifyRepositoryBinding({ codeRoot: root, repository: 'https://github.com/example/other' }).catch((e) => e);
    assert.equal(error.code, 'CODE_REPOSITORY_MISMATCH');
    await mkdir(path.join(root, 'sub'));
    await assert.rejects(verifyRepositoryBinding({ codeRoot: path.join(root, 'sub'), repository: null }), { code: 'CODE_ROOT_NOT_REPOSITORY_ROOT' });
    await assert.rejects(verifyRepositoryBinding({ codeRoot: dir, repository: null }), { code: 'CODE_ROOT_NOT_GIT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

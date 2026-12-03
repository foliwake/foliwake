// Init with the wrong checkout is refused before
// the site binding is written.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

import { createSiteContext } from '../../dist/sites/context.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { makeProject } from '../publish/sites-helpers.js';

test('checkBinding({ intent: "init" }) verifies the repository before writing any binding', async () => {
  const project = await makeProject({ ids: ['a'], remotes: { a: 'git@github.com:example/site-a.git' } });
  const store = createMemoryStore();
  try {
    const site = project.site('a');
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/example/someone-else.git'], { cwd: site.codeRoot });
    const ctx = await createSiteContext(site, { store, ensure: false });
    await assert.rejects(ctx.checkBinding({ intent: 'init' }), { code: 'CODE_REPOSITORY_MISMATCH' });
    assert.deepEqual(store.keys(), [], 'nothing written to the bucket');
    ctx.close();

    execFileSync('git', ['remote', 'set-url', 'origin', 'git@github.com:example/site-a.git'], { cwd: site.codeRoot });
    const fixed = await createSiteContext(site, { store, ensure: false });
    await fixed.checkBinding({ intent: 'init' });
    assert.ok(store.keys().includes('site.json'));
    fixed.close();
  } finally {
    await project.cleanup();
  }
});

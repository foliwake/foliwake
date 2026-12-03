// Bootstrap after content-only releases must keep the code's
// source revision (content releases do not repeat it).
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { createBranchManager } from '../../dist/branches/index.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from '../integration/helpers.js';

test('bootstrap after publish and unpublish records the init commit as source revision', async () => {
  const workspace = await createWorkspace();
  const store = createMemoryStore();
  const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
  const publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
  const branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
  try {
    const init = await publisher.init({ requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(init.state));
    const head = await workspace.git('rev-parse', 'HEAD');
    assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['home', 'help'], requestedBy: 'test' })).state));
    assert.ok(['committed', 'done'].includes((await publisher.unpublish({ pages: ['help'], requestedBy: 'test' })).state));

    const result = await branches.bootstrap({ requestedBy: 'test' });
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.equal(result.sourceRevision, `git:${head}`);
    const [entry] = (await branches.history('main')).selections;
    assert.equal(entry.sourceRevision, `git:${head}`);
  } finally {
    branches.close();
    publisher.close();
    await workspace.remove();
  }
});

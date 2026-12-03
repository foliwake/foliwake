// Speed work package W2: one binding check per operation. A site context's OWN recent
// checkBinding({ intent: 'use' }) report stands for openPublisher()'s check; anything else (another
// context's report, an init report, a copy, an old report, none) is checked again. Binding
// refusals are unchanged.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { afterEach, beforeEach, mock, test } from 'node:test';

import { SiteBindingError, stateBindingPath } from '../../dist/sites/binding.js';
import { CHECKED_BINDING_MAX_AGE_MS, createSiteContext } from '../../dist/sites/context.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { makeProject } from '../publish/sites-helpers.js';

let project;
const contexts = [];
beforeEach(async () => {
  project = await makeProject({ ids: ['a'] });
});
afterEach(async () => {
  mock.timers.reset();
  while (contexts.length) contexts.pop().close();
  await project.cleanup();
});

// A memory store that counts reads of the binding record.
function countingStore() {
  const inner = createMemoryStore();
  const counts = { binding: 0 };
  return {
    counts,
    store: {
      kind: inner.kind,
      get: (key) => {
        if (key === 'site.json') counts.binding += 1;
        return inner.get(key);
      },
      putCreateOnly: (...a) => inner.putCreateOnly(...a),
      putIfMatch: (...a) => inner.putIfMatch(...a),
    },
  };
}
async function ctx(store) {
  const context = await createSiteContext(project.site('a'), { store });
  contexts.push(context);
  return context;
}
async function initialized() {
  const { store, counts } = countingStore();
  const context = await ctx(store);
  await context.checkBinding({ intent: 'init' });
  const publisher = await context.openPublisher();
  await publisher.init();
  publisher.close();
  counts.binding = 0;
  return { store, counts, context };
}

test("the context's own recent 'use' report stands for openPublisher's check", async () => {
  const { counts, context } = await initialized();
  const report = await context.checkBinding({ intent: 'use' });
  assert.equal(counts.binding, 1);
  const publisher = await context.openPublisher({ checkedBinding: report });
  assert.equal(counts.binding, 1, 'no second identical check');
  publisher.close();
});

test('another context\'s report, a copy, an init report or none: checked again', async () => {
  const { store, counts, context } = await initialized();
  const other = await ctx(store);
  const foreign = await other.checkBinding({ intent: 'use' });
  counts.binding = 0;
  for (const checkedBinding of [foreign, { ...(await context.checkBinding({ intent: 'use' })) }, undefined]) {
    const before = counts.binding;
    const publisher = await context.openPublisher(checkedBinding ? { checkedBinding } : {});
    assert.equal(counts.binding - before, 1, 'checked again');
    publisher.close();
  }
  // An init report never stands for the 'use' check that verifies the bindings it created.
  const init = await context.checkBinding({ intent: 'init' });
  const before = counts.binding;
  const p = await context.openPublisher({ checkedBinding: init });
  p.close();
  assert.equal(counts.binding - before, 1, 'checked again after an init check');
});

test('an old report is checked again', async () => {
  const { counts, context } = await initialized();
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const report = await context.checkBinding({ intent: 'use' });
  mock.timers.tick(CHECKED_BINDING_MAX_AGE_MS + 1);
  const publisher = await context.openPublisher({ checkedBinding: report });
  assert.equal(counts.binding, 2);
  publisher.close();
});

test('refusals are unchanged: a state directory that lost its binding is refused by the check', async () => {
  const { context } = await initialized();
  await rm(stateBindingPath(project.site('a').stateDir));
  await assert.rejects(context.checkBinding({ intent: 'use' }), (e) => e instanceof SiteBindingError && e.code === 'SITE_NOT_ADOPTED');
  await assert.rejects(context.openPublisher(), (e) => e instanceof SiteBindingError && e.code === 'SITE_NOT_ADOPTED');
});

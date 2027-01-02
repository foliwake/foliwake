// A configured site on a folder store, with the collection `recipes`, and core over it. Not a test file.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { createWorkspace } from '../integration/helpers.js';
import { done, lookupCodeFiles, RECIPES } from './lookup-site.js';

const siteEntry = (folder) => ({
  id: 'kitchen',
  org: 'acme',
  code: { root: './', repository: null },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
  storage: { endpoint: `file:${folder}/store`, bucket: 'kitchen' },
  stateDir: './.foliwake/kitchen',
  liveHosts: ['kitchen.localhost'],
  previewBaseHost: 'preview.kitchen.localhost',
  collections: {},
});
const PAGE = '---\nid: help\npath: /help\ntitle: Help\n---\n\n# Help\n\nHow to cook.\n';

export const SITE = 'kitchen';

/** Its first release is made; the caller's test closes it. */
export async function configuredSite(t) {
  const workspace = await createWorkspace();
  t.after(() => workspace.remove());
  const config = workspace.file('foliwake.config.json');
  for (const folder of ['models', 'collections', 'content/data'])
    await mkdir(workspace.file(folder), { recursive: true });
  const rows = (next) => workspace.write('content/data/recipes.json', JSON.stringify(next));
  for (const [file, text] of Object.entries(lookupCodeFiles())) await workspace.write(file, text);
  await workspace.write('content/help.md', PAGE);
  await workspace.write('foliwake.config.json', JSON.stringify({ version: 1, sites: [siteEntry(workspace.cwd)] }));
  await rows(RECIPES);
  await workspace.commit('site');
  const runtime = createCliRuntime({ configFile: config, contentFolder: null, debug: false });
  t.after(() => closeCore(runtime));
  const publisher = await runtime.openPublisher('kitchen', { initialize: true });
  done(await publisher.init({ requestedBy: 'test' }));
  publisher.close();
  const core = createOperatorCaller(runtime);
  /** The result of an operation that must succeed. */
  const finished = async (operation) => {
    const wait = { site: 'kitchen', id: operation.id, until: 'delivery', timeoutMs: 60_000 };
    const ended = await core.operations.wait(wait);
    assert.equal(ended.state, 'succeeded', JSON.stringify(ended.error));
    return ended.result;
  };
  return { config, rows, runtime, core, finished };
}

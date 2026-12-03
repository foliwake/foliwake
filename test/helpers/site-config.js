// A project configuration with one site for a workspace laid out like the demo:
// the code at its root, Markdown in ./content. Live answers on 127.0.0.1 and
// preview on localhost, so a test reaches both without host names of its own.
import { realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { loadProjectConfig, selectSite } from '../../dist/sites/config.js';

export const SITE_ID = 'local';

export async function writeSiteConfig(cwd, { bucket = 'foliwake-test-unused', endpoint = 'http://127.0.0.1:8333', env = process.env, ...site } = {}) {
  const file = path.join(await realpath(cwd), 'foliwake.config.json');
  const entry = { id: SITE_ID, code: { root: '.', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], storage: { endpoint, bucket }, stateDir: './.foliwake', liveHosts: ['127.0.0.1'], previewBaseHost: 'localhost', ...site };
  await writeFile(file, `${JSON.stringify({ version: 1, sites: [entry] }, null, 2)}\n`);
  return { file, config: selectSite(await loadProjectConfig({ file, env }), SITE_ID) };
}

// Sites created without code over a folder store, and the code their first preview brings (first-preview*.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { openStore } from '../../dist/store/index.js';
import { createWorkspace } from '../integration/helpers.js';
import { asRole } from './helpers.js';

const run = promisify(execFile);

export const pageOf = (body) => ({
  path: 'index.md',
  data: Buffer.from(`---\nid: home\npath: /\ntitle: Home\n---\n\n# Home\n\n${body}\n`).toString('base64'),
});

export function succeeded(operation) {
  assert.equal(operation.state, 'succeeded', JSON.stringify([operation.error, operation.result]).slice(0, 2000));
  return operation;
}

/** An installation that creates sites, and a project (`workspace`) whose last commit is `code`. */
export async function codelessSites() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-first-preview-'));
  const workspace = await createWorkspace();
  const configFile = path.join(dir, 'foliwake.config.json');
  const storage = { endpoint: pathToFileURL(path.join(dir, 'storage')).href, bucket: '{site}', createBucket: true };
  const config = {
    version: 1,
    addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' },
    sites: [],
    provisioning: { sitesDir: 'sites', stateDir: 'state', storage },
  };
  await writeFile(configFile, JSON.stringify(config));

  /** The workspace's last commit as a preview brings it. */
  async function bundle() {
    const file = path.join(dir, 'code.bundle');
    await run('git', ['bundle', 'create', '--quiet', file, 'HEAD'], { cwd: workspace.cwd });
    const commit = await workspace.git('rev-parse', 'HEAD');
    return { bundle: (await readFile(file)).toString('base64'), commit };
  }

  const code = await bundle();
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  const as = (grant, on = runtime) => createCaller(on, { grant });
  const core = as(asRole('acme', 'admin'));
  const wait = ({ site, id }) => core.operations.wait({ site, id, until: 'commit', timeoutMs: 60_000 });

  async function push(site, body, selected = null) {
    const files = [pageOf(body)];
    return wait(await core.sources.push({ site, source: 'content', files, expect: { selected } }));
  }
  /** A site created without code, and the sync of its first push. */
  async function create(site, body = 'First words.') {
    const created = succeeded(await wait(await core.sites.create({ site, expect: { absent: true } })));
    assert.deepEqual(created.result.releaseOne, { state: 'waiting' });
    return push(site, body);
  }
  const preview = async (site, options = {}, caller = core) =>
    wait(await caller.channels.preview({ site, pages: null, expect: { preview: null }, ...options }));

  const storeOf = async (site) => openStore((await runtime.siteSettings(site)).store);
  const hasLive = async (site) => (await (await storeOf(site)).get('refs/live.json')).status === 'ok';

  async function close() {
    try {
      await closeCore(runtime);
    } finally {
      await workspace.remove();
      await rm(dir, { recursive: true, force: true });
    }
  }
  return { dir, workspace, code, bundle, runtime, as, core, wait, push, create, preview, storeOf, hasLive, close };
}

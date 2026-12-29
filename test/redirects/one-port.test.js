import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { startOnePortServer } from '../../dist/server/one-port/server.js';
import { serverSettings } from '../../dist/server/one-port/settings.js';
import { redirectDelivery, redirectInventoryWarning } from '../../dist/sites/redirect-delivery.js';
import { cleanupAll, makeWorkspace } from '../publish/helpers.js';
import { committed, workspace } from './publisher.js';

after(cleanupAll);
delete process.env.FOLIWAKE_REDIRECT_ORIGINS;
delete process.env.FOLIWAKE_DEFAULT_CONFIG;

async function installation() {
  const dataDir = await makeWorkspace({ git: false, content: false });
  const settings = serverSettings({ FOLIWAKE_PUBLIC_ORIGIN: 'http://admin.example.com' }, { dataDir, port: 0 });
  const configFile = path.join(dataDir, 'foliwake.config.json');
  await mkdir(path.join(dataDir, 'storage', 'paper'), { recursive: true, mode: 0o700 });
  const entry = {
    id: 'local',
    code: { root: './code', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
    storage: { endpoint: pathToFileURL(path.join(dataDir, 'storage')).href, bucket: 'paper' },
    stateDir: './state',
    liveHosts: ['paper.example.com', 'news.example.com'],
    previewBaseHost: 'paper.' + settings.previewDomain,
  };
  await writeFile(configFile, JSON.stringify({ version: 1, sites: [entry] }));
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  const site = await runtime.siteSettings('local');
  const start = () => startOnePortServer({ settings, configFile, runtime, log() {} });
  return { site, start, dataDir };
}

test('the one-port server registers its bound port for both channels and forgets it on close', async () => {
  const { site, start } = await installation();
  const check = redirectDelivery(site);
  const server = await start();
  try {
    assert.equal(await check('preview'), true);
    assert.equal(await check('live'), true);
  } finally {
    await server.close();
  }
  assert.match(redirectInventoryWarning(site, 'live'), /live listener.*server's core API/);
});

test('redirects-only recovery waits for the one-port server to bind before retrying the live write', async (t) => {
  const { site, start, dataDir } = await installation();
  const store = createFilesystemStore({ root: path.join(dataDir, 'storage', 'paper') });
  t.after(() => store.close());
  const hooks = {
    beforeCas(intent) {
      if (intent.kind === 'content_publish' && !intent.pages.length) throw new Error('interrupted');
    },
  };
  let recovering = false;
  const delivery = async (channel) => {
    if (!recovering) return true;
    const starting = start();
    t.after(async () => (await starting).close());
    return redirectDelivery(site)(channel);
  };
  const { publisher, publish, release } = await workspace(t, delivery, { store, hooks });
  const preview = committed(await publisher.preview());
  committed(await publisher.publish({ pages: ['new'] }));
  await assert.rejects(publish(preview), /interrupted/);
  assert.equal((await release()).rules, undefined);
  recovering = true;
  await publisher.recover();
  assert.equal((await release()).rules?.get('/old').destination, '/new');
});

test('a separate command uses the container listener only for its own configuration', async (t) => {
  const { site, start, dataDir } = await installation();
  const server = await start();
  t.after(() => server.close());
  const env = {
    ...process.env,
    FOLIWAKE_DEFAULT_CONFIG: site.configFile,
    FOLIWAKE_DATA_DIR: dataDir,
    FOLIWAKE_PORT: String(server.port),
    FOLIWAKE_LISTEN_HOST: '0.0.0.0',
    FOLIWAKE_REDIRECT_ORIGINS: '',
  };
  const script = `
    import { loadProjectConfig } from './dist/sites/config.js';
    import { redirectDelivery } from './dist/sites/redirect-delivery.js';
    const project = await loadProjectConfig({ file: process.env.FOLIWAKE_DEFAULT_CONFIG });
    const site = project.sites.get('local');
    const check = redirectDelivery(site);
    const other = redirectDelivery({ ...site, configFile: site.configFile + '.other' });
    console.log(JSON.stringify([await check('live'), await check('preview'), await other('live')]));
  `;
  const args = ['--input-type=module', '-e', script];
  const { stdout } = await promisify(execFile)(process.execPath, args, { env, timeout: 15000 });
  assert.deepEqual(JSON.parse(stdout), [true, true, false]);
});

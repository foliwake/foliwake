// Delivery never depends on a content-source plugin:
// with a broken plugin package and an uninstalled plugin in the
// configuration, `serve` and `rollback` start without importing any plugin
// package; `sources` shows the plugin diagnostics; checking another site's
// sources (a dashboard save) is not blocked. Real local store (SeaweedFS).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { loadProjectConfig } from '../../dist/sites/config.js';
import { checkSourcesWithRegistry } from '../../dist/sources/config.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { REPO, registryOf } from './helpers.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;
const CLI = path.join(REPO, 'src/cli/foliwake.js');

function run(args, env, { until } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (until && until.test(stdout)) child.kill('SIGTERM');
    });
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

describe('delivery with a broken or uninstalled plugin', { skip }, () => {
  let project;
  let env;
  let marker;
  let pluginsFile;

  before(async () => {
    project = await makeProject();
    // A package that records being imported, then throws.
    marker = path.join(project.root, 'imported.marker');
    const pkg = path.join(project.root, 'node_modules', 'broken-source');
    await mkdir(pkg, { recursive: true });
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'broken-source', version: '1.0.0', type: 'module', main: 'index.js' }));
    await writeFile(path.join(pkg, 'index.js'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'imported');\nthrow new Error('broken plugin package');\n`);
    pluginsFile = path.join(project.root, 'foliwake.plugins.json');
    await writeFile(pluginsFile, JSON.stringify({ version: 1, plugins: [{ package: 'broken-source' }] }));
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    config.sites = config.sites.map((site) => (site.id === 'a'
      ? { ...site, sources: [
          { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: site.sources[0].settings.root } },
          { id: 'broken', plugin: 'broken-source', owns: ['/broken'], settings: {} },
          { id: 'docs', plugin: 'google-docs', owns: ['/docs'], settings: {}, enabled: false },
        ] }
      : site));
    await writeFile(project.file, JSON.stringify(config, null, 2));
    env = { ...process.env, FOLIWAKE_PLUGINS: pluginsFile, FOLIWAKE_CONFIG: project.file, FOLIWAKE_SETTLE_DELAY_MS: '20', NODE_NO_WARNINGS: '1' };
  });

  after(async () => {
    if (!project) return;
    for (const id of ['a', 'b']) await deleteTestBucket(project.site(id).store);
    await project.cleanup();
  });

  test('loading the configuration, init, serve and rollback never import a plugin package', async () => {
    const loaded = await loadProjectConfig({ file: project.file, env });
    assert.equal(loaded.sites.get('a').sources.length, 3);
    assert.equal(existsSync(marker), false);
    const init = await run(['code', 'prepare', '--site', 'a'], env);
    assert.equal(init.code, 0, init.stderr);
    const port = await freePort();
    const serve = await run(['serve', 'live', '--port', String(port)], env, { until: /Live\s+a\s+http/ });
    assert.match(serve.stdout, /Live\s+a\s+http/, serve.stderr);
    const rollback = await run(['release', 'rollback', `sr_${'0'.repeat(32)}`, '--expect', `sr_${'1'.repeat(32)}`, '--site', 'a', '--yes'], env);
    assert.notEqual(rollback.code, 0);
    assert.doesNotMatch(rollback.stderr, /plugin/i);
    assert.equal(existsSync(marker), false, 'no plugin package was imported on the delivery path');
  });

  test('`sources` shows the plugin diagnostics; another site’s sources check is not blocked', async () => {
    const listed = await run(['source', 'list', '--site', 'a', '--json'], env);
    assert.equal(listed.code, 0, listed.stderr);
    const json = JSON.parse(listed.stdout);
    assert.ok(json.registryProblems.some((p) => p.package === 'broken-source' && p.message === 'This plugin cannot be loaded.'));
    assert.doesNotMatch(listed.stdout, /broken plugin package/);
    const broken = json.sources.find((s) => s.id === 'broken');
    assert.equal(broken.status, 'unavailable');
    const docs = json.sources.find((s) => s.id === 'docs');
    assert.equal(docs.status, 'disabled', 'google-docs is shipped, not selected by this registry: disabled by configuration');
    assert.match(docs.problem, /disabled by configuration/);
    const registry = await registryOf(pluginsFile);
    const b = (await loadProjectConfig({ file: project.file, env })).sites.get('b');
    assert.deepEqual(checkSourcesWithRegistry(b.sources, registry), []);
    const a = (await loadProjectConfig({ file: project.file, env })).sites.get('a');
    assert.ok(checkSourcesWithRegistry(a.sources, registry).some((p) => p.code === 'SOURCE_PLUGIN_UNAVAILABLE' && /broken/.test(p.message)));
  });
});

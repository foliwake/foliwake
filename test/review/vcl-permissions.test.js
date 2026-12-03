// Regression (fixed): the rendered Varnish configuration embeds
// every site's purge token. Token files are 0600; the VCL stays 0644 so the
// container's varnishd (uid 1000) can read the bind mount on Linux whatever the
// host uid (see vcl-linux-uid.test.js), and is protected by its 0700 directory instead,
// replaced by rename (no window with new tokens in an old 0644 file). Files
// from earlier versions are tightened. A real Varnish container loads the
// rendered file and accepts each site's token.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { createVarnishPurger } from '../../dist/cdn/varnish.js';
import { VARNISH_IMAGE } from '../helpers/varnish.js';
import { PROJECT_ROOT } from '../integration/helpers.js';

const run = promisify(execFile);
const mode = async (file) => (await stat(file)).mode & 0o777;
const dockerAvailable = await run('docker', ['image', 'inspect', VARNISH_IMAGE]).then(() => true, () => false);

test('cache:up keeps tokens 0600 and the VCL in a 0700 directory, tightening existing files; real Varnish loads it', {
  skip: dockerAvailable ? false : `Docker or ${VARNISH_IMAGE} not available`,
}, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-r08-'));
  const name = `foliwake-test-varnish-r08-${randomBytes(4).toString('hex')}`;
  try {
    // Files from an earlier version: world-readable directories, VCL and token file.
    const vcl = path.join(dir, 'out', 'new', 'default.vcl'); // directory created by this run → protected
    const tokenFile = path.join(dir, 'state', 'a', 'cache', 'purge-token');
    await mkdir(path.dirname(tokenFile), { recursive: true });
    await chmod(path.dirname(tokenFile), 0o755);
    await writeFile(tokenFile, `${'a'.repeat(32)}\n`, { mode: 0o644 });
    await chmod(tokenFile, 0o644);

    const site = (id) => ({
      id, code: { root: `./${id}`, repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}-content` } }],
      storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-r08-${id}` }, stateDir: `./state/${id}`,
      liveHosts: [`${id}.localhost`], previewBaseHost: `preview.${id}.localhost`,
    });
    const config = path.join(dir, 'foliwake.config.json');
    await writeFile(config, JSON.stringify({ version: 1, listeners: { livePort: 18899 }, sites: [site('a'), site('b')] }));
    const env = { ...process.env, FOLIWAKE_CACHE_VCL_OUTPUT: vcl };
    delete env.FOLIWAKE_CONFIG;
    await run(process.execPath, [path.join(PROJECT_ROOT, 'src/cdn/setup.js'), '--config', config], { cwd: PROJECT_ROOT, env });

    assert.equal(await mode(path.dirname(vcl)), 0o700, 'VCL directory 0700');
    assert.equal(await mode(vcl), 0o644, 'VCL readable by the container user');
    assert.equal(await mode(tokenFile), 0o600, 'existing token file tightened to 0600');
    assert.equal(await mode(path.dirname(tokenFile)), 0o700, 'existing token directory tightened to 0700');
    const tokenB = path.join(dir, 'state', 'b', 'cache', 'purge-token');
    assert.equal(await mode(tokenB), 0o600, 'new token file created 0600');
    const text = await readFile(vcl, 'utf8');
    const tokens = { a: 'a'.repeat(32), b: (await readFile(tokenB, 'utf8')).trim() };
    assert.ok(text.includes(tokens.a) && text.includes(tokens.b), 'VCL carries both sites\' tokens');
    // A second run replaces the file by rename (new inode, no temp files left).
    const inode = (await stat(vcl)).ino;
    await run(process.execPath, [path.join(PROJECT_ROOT, 'src/cdn/setup.js'), '--config', config], { cwd: PROJECT_ROOT, env });
    assert.notEqual((await stat(vcl)).ino, inode);
    assert.deepEqual((await readdir(path.dirname(vcl))).filter((f) => f.endsWith('.tmp')), []);
    // An existing directory that others can enter is not changed, but reported.
    const shared = path.join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o755);
    const warned = await run(process.execPath, [path.join(PROJECT_ROOT, 'src/cdn/setup.js'), '--config', config], { cwd: PROJECT_ROOT, env: { ...env, FOLIWAKE_CACHE_VCL_OUTPUT: path.join(shared, 'default.vcl') } });
    assert.match(warned.stderr, /accessible to other users/);
    assert.equal(await mode(shared), 0o755);

    // A real Varnish reads the 0600 file through the read-only bind mount.
    await run('docker', ['run', '-d', '--name', name, '-p', '127.0.0.1:0:80', '-v', `${vcl}:/etc/varnish/default.vcl:ro`, VARNISH_IMAGE]);
    let endpoint;
    for (let i = 0; i < 80 && !endpoint; i++) {
      try {
        const port = Number((await run('docker', ['port', name, '80/tcp'])).stdout.trim().split(':').pop());
        await fetch(`http://127.0.0.1:${port}/__cache-probe`, { headers: { Host: 'a.localhost' } }).then((r) => r.arrayBuffer());
        endpoint = `http://127.0.0.1:${port}`;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    assert.ok(endpoint, `Varnish did not start with the 0600 VCL:\n${(await run('docker', ['logs', name]).catch((e) => e)).stderr ?? ''}`);
    for (const id of ['a', 'b']) await createVarnishPurger({ endpoint, token: tokens[id] }).purge({ allHtml: true });
    await assert.rejects(createVarnishPurger({ endpoint, token: 'x'.repeat(32) }).purge({ allHtml: true }), /cache BAN answered/);
  } finally {
    await run('docker', ['rm', '-f', name]).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

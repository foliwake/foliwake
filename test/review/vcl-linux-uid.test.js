// Regression of the VCL permissions fix: `cache:up` once wrote .foliwake/cache/default.vcl
// with mode 0600, owned by the invoking user. docker-compose.yml bind-mounts
// that file into varnish:9.0.4, whose varnishd runs as user `varnish`
// (uid 1000). On Docker Desktop (macOS) file sharing hides host ownership, so
// vcl-permissions.test.js passes there; on a Linux host the container sees the host
// uid and mode unchanged, so for any user whose uid is not 1000 (CI runners
// are often 1001, many workstations 1001+) varnishd fails with
// "Cannot read -f file '/etc/varnish/default.vcl' (Permission denied)".
//
// Simulation of the Linux bind mount: the VCL rendered by the real
// src/cdn/setup.js is copied into a Docker volume with the SAME mode and
// owner uid 1001, then compiled by the real image as its default user.
// Creates and removes its own Docker volume foliwake-rereview-*.
//
// Expected: Varnish can read the rendered VCL whatever the host uid.
// Observed: Permission denied (exit 2).
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { VARNISH_IMAGE } from '../helpers/varnish.js';
import { PROJECT_ROOT } from '../integration/helpers.js';

const run = promisify(execFile);
const dockerAvailable = await run('docker', ['image', 'inspect', VARNISH_IMAGE]).then(() => true, () => false);

function dockerWithStdin(args, input) {
  return new Promise((resolve, reject) => {
    const proc = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    proc.stderr.on('data', (c) => (err += c));
    proc.on('error', reject);
    proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`docker ${args.join(' ')}: ${code} ${err}`))));
    proc.stdin.end(input);
  });
}

test('the rendered VCL stays readable by the Varnish container for a Linux host uid other than 1000', {
  skip: dockerAvailable ? false : `Docker or ${VARNISH_IMAGE} not available`,
}, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-rereview-vcl-uid-'));
  const volume = `foliwake-rereview-vcl-uid-${randomBytes(4).toString('hex')}`;
  try {
    const vcl = path.join(dir, 'out', 'default.vcl');
    const site = (id) => ({
      id, code: { root: `./${id}`, repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}-content` } }],
      storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-rereview-${id}` }, stateDir: `./state/${id}`,
      liveHosts: [`${id}.localhost`], previewBaseHost: `preview.${id}.localhost`,
    });
    const config = path.join(dir, 'foliwake.config.json');
    await writeFile(config, JSON.stringify({ version: 1, listeners: { livePort: 18898 }, sites: [site('a')] }));
    const env = { ...process.env, FOLIWAKE_CACHE_VCL_OUTPUT: vcl };
    delete env.FOLIWAKE_CONFIG;
    await run(process.execPath, [path.join(PROJECT_ROOT, 'src/cdn/setup.js'), '--config', config], { cwd: PROJECT_ROOT, env });
    const mode = ((await stat(vcl)).mode & 0o777).toString(8);

    await run('docker', ['volume', 'create', volume]);
    await dockerWithStdin(['run', '--rm', '-i', '--user', '0', '-v', `${volume}:/v`, '--entrypoint', 'sh', VARNISH_IMAGE, '-c',
      `cat > /v/default.vcl && chmod ${mode} /v/default.vcl && chown 1001:1001 /v/default.vcl`], await readFile(vcl));
    const compiled = await run('docker', ['run', '--rm', '-v', `${volume}:/etc/varnish:ro`, '--entrypoint', 'varnishd', VARNISH_IMAGE, '-C', '-f', '/etc/varnish/default.vcl'])
      .then(() => ({ ok: true }), (error) => ({ ok: false, stderr: error.stderr }));
    assert.ok(compiled.ok, `varnishd cannot read the mode-${mode} VCL owned by uid 1001: ${compiled.stderr?.trim()}`);
  } finally {
    await run('docker', ['volume', 'rm', '-f', volume]).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

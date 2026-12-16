// A private Varnish container (same image and VCL template as
// docker-compose.yml) in front of a backend on the host's loopback.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { renderVcl } from '../../dist/cdn/varnish.js';

export const VARNISH_IMAGE = 'varnish:9.0.4';
const run = (...args) => promisify(execFile)('docker', args);

/**
 * `vcl`: a rendered VCL to run instead of the single-site template (its purge token is then not `token`). `memory`: the
 * size of the one storage the image starts with; `args`: further arguments of varnishd, such as a second storage.
 */
export async function startVarnish({ backendPort, vcl = null, memory = null, args = [] }) {
  const token = randomBytes(16).toString('hex');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-varnish-'));
  await writeFile(path.join(dir, 'default.vcl'), vcl ?? (await renderVcl({ backendPort, purgeToken: token })));
  const name = `foliwake-test-varnish-${randomBytes(4).toString('hex')}`;
  const size = memory === null ? [] : ['-e', `VARNISH_SIZE=${memory}`];
  const mount = `${dir}/default.vcl:/etc/varnish/default.vcl:ro`;
  const options = ['-d', '--name', name, '-p', '127.0.0.1:0:80', '-v', mount, ...size];
  await run('run', ...options, VARNISH_IMAGE, ...args);
  let port;
  for (let i = 0; i < 80 && !port; i++) {
    try {
      port = Number((await run('port', name, '80/tcp')).stdout.trim().split(':').pop());
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!port) {
    const logs = await run('logs', name).catch((error) => ({ stdout: '', stderr: error.message }));
    await run('rm', '-f', name).catch(() => {});
    throw new Error(`Varnish did not start:\n${logs.stdout}${logs.stderr}`);
  }
  const endpoint = `http://127.0.0.1:${port}`;
  // Wait until Varnish answers (the probe may still mark the backend sick).
  for (let i = 0; i < 80; i++) {
    try {
      await fetch(`${endpoint}/__cache-probe`).then((res) => res.arrayBuffer());
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return {
    endpoint,
    token,
    /** Counters of varnishstat by name, such as `SMA.s0.g_bytes`. */
    async counters(pattern) {
      const { stdout } = await run('exec', name, 'varnishstat', '-j', '-f', pattern);
      const { counters } = JSON.parse(stdout);
      return Object.fromEntries(Object.entries(counters).map(([counter, { value }]) => [counter, value]));
    },
    /** Loads another VCL into the running Varnish, as its container does when the file changes; rejects if refused. */
    async reload(text) {
      const file = path.join(dir, 'next.vcl');
      await writeFile(file, text, { mode: 0o644 });
      await run('cp', file, `${name}:/tmp/next.vcl`);
      await run('exec', name, 'varnishreload', '/tmp/next.vcl');
    },
    // Probe: 1 s interval, 2 of 3 good samples; wait until the backend is seen healthy or sick.
    waitForProbe: (ms = 4000) => new Promise((resolve) => setTimeout(resolve, ms)),
    remove: async () => {
      await run('rm', '-f', name).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}

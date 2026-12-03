// A private Varnish container running the multi-site VCL in front
// of a sites origin on the host's loopback. Same image as test/helpers/varnish.js;
// containers are named foliwake-test-varnish-sites-* and removed by remove().
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { renderSitesVcl } from '../../dist/cdn/varnish.js';
import { VARNISH_IMAGE } from './varnish.js';

const run = (...args) => promisify(execFile)('docker', args);

// sites: [{ id, hosts }]; a random purge token is generated per site.
export async function startSitesVarnish({ backendPort, sites }) {
  const tokens = Object.fromEntries(sites.map((site) => [site.id, randomBytes(16).toString('hex')]));
  const vcl = await renderSitesVcl({ backendPort, sites: sites.map((site) => ({ ...site, purgeToken: tokens[site.id] })) });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-varnish-sites-'));
  await writeFile(path.join(dir, 'default.vcl'), vcl);
  const name = `foliwake-test-varnish-sites-${randomBytes(4).toString('hex')}`;
  await run('run', '-d', '--name', name, '-p', '127.0.0.1:0:80', '-v', `${dir}/default.vcl:/etc/varnish/default.vcl:ro`, VARNISH_IMAGE);
  const remove = async () => {
    await run('rm', '-f', name).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  };
  let port;
  for (let i = 0; i < 80 && !port; i++) {
    try {
      port = Number((await run('port', name, '80/tcp')).stdout.trim().split(':').pop());
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  let ready = false;
  const endpoint = `http://127.0.0.1:${port}`;
  for (let i = 0; port && i < 80 && !ready; i++) {
    try {
      await fetch(`${endpoint}/__cache-probe`).then((res) => res.arrayBuffer());
      ready = true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!ready) {
    const logs = await run('logs', name).catch((error) => ({ stdout: '', stderr: error.message }));
    await remove();
    throw new Error(`Varnish did not start:\n${logs.stdout}${logs.stderr}`);
  }
  return {
    name,
    endpoint,
    port,
    tokens,
    vcl,
    // Probe: 1 s interval, 2 of 3 good samples.
    waitForProbe: (ms = 4000) => new Promise((resolve) => setTimeout(resolve, ms)),
    // { site_0: 'healthy' | 'sick', … } from varnishadm backend.list.
    async backendHealth() {
      const { stdout } = await run('exec', name, 'varnishadm', 'backend.list');
      const health = {};
      for (const line of stdout.split('\n')) {
        const match = /(?:^|\.)(site_\d+|unrouted)\s.*?\b(healthy|sick)\b/i.exec(line);
        if (match) health[match[1]] = match[2].toLowerCase();
      }
      return health;
    },
    remove,
  };
}

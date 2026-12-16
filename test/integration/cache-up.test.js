// `pnpm cache:up -- --config <file>` reaches the VCL renderer and
// Docker receives only the compose command (package-script entry point).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { PROJECT_ROOT } from './helpers.js';

test('pnpm cache:up -- --config renders the multi-site VCL and starts only the compose service', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-cache-up-'));
  try {
    const bin = path.join(dir, 'bin');
    const log = path.join(dir, 'docker-args.txt');
    await promisify(execFile)('mkdir', ['-p', bin]);
    await writeFile(path.join(bin, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\n`);
    await chmod(path.join(bin, 'docker'), 0o755);
    const site = (id) => ({
      id, code: { root: `./${id}`, repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}-content` } }],
      storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-demo-${id}` }, stateDir: `./state/${id}`,
      liveHosts: [`${id}.localhost`], previewBaseHost: `preview.${id}.localhost`,
    });
    await writeFile(path.join(dir, 'foliwake.config.json'), JSON.stringify({ version: 1, listeners: { livePort: 18888 }, sites: [site('a'), site('b')] }));
    const vcl = path.join(dir, 'out.vcl');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FOLIWAKE_CACHE_VCL_OUTPUT: vcl };
    delete env.FOLIWAKE_CONFIG;
    const { stdout } = await promisify(execFile)('pnpm', ['-s', 'cache:up', '--', '--config', path.join(dir, 'foliwake.config.json')], { cwd: PROJECT_ROOT, env });
    assert.match(stdout, /Multi-site Varnish config written for live origin port 18888 \(a, b\)/);
    const text = await readFile(vcl, 'utf8');
    assert.match(text, /a\.localhost/);
    assert.match(text, /b\.localhost/);
    assert.match(text, /"18888"/);
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['compose', '--profile', 'cache', 'up', '-d', 'varnish']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the launcher takes the default configuration of an installation; FOLIWAKE_CONFIG, also empty, comes first', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-cache-default-'));
  const site = (id) => ({
    id,
    code: { root: `./${id}`, repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}-content` } }],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-demo-${id}` },
    stateDir: `./state/${id}`,
    liveHosts: [`${id}.localhost`],
    previewBaseHost: `preview.${id}.localhost`,
  });
  const config = async (id) => {
    const file = path.join(dir, `${id}.json`);
    await writeFile(file, JSON.stringify({ version: 1, sites: [site(id)] }));
    return file;
  };
  const render = async (named) => {
    const env = { ...process.env, FOLIWAKE_CACHE_VCL_OUTPUT: path.join(dir, 'out.vcl'), ...named };
    if (named.FOLIWAKE_CONFIG === undefined) delete env.FOLIWAKE_CONFIG;
    const options = { cwd: dir, env, timeout: 60_000, killSignal: 'SIGKILL' };
    const launcher = path.join(PROJECT_ROOT, 'src/cdn/setup.js');
    return promisify(execFile)(process.execPath, [launcher], options).catch((error) => error);
  };
  try {
    const FOLIWAKE_DEFAULT_CONFIG = await config('offered');
    assert.match((await render({ FOLIWAKE_DEFAULT_CONFIG })).stdout, /\(offered\)/);
    const named = await render({ FOLIWAKE_DEFAULT_CONFIG, FOLIWAKE_CONFIG: await config('chosen') });
    assert.match(named.stdout, /\(chosen\)/);
    const none = await render({ FOLIWAKE_DEFAULT_CONFIG, FOLIWAKE_CONFIG: '' });
    assert.equal(none.code, 2);
    assert.match(none.stderr, /needs a project configuration/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

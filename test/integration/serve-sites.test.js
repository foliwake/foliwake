// `serve all --config` with configured preview credentials starts
// live; an unreachable store gates only its own site (CLI startup).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { deleteTestBucket } from '../store/helpers.js';
import { PROJECT_ROOT } from './helpers.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const TOKEN = 'preview-token-for-site-a-0123456789abcdef';
const STORE = { endpoint: 'http://127.0.0.1:8333', region: 'us-east-1', accessKeyId: 'foliwake-local-access', secretAccessKey: 'foliwake-local-secret-not-for-production' };

function get(port, pathname, host, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname, headers: { Host: host, ...headers } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    }).on('error', reject);
  });
}

let dir;
let child;
let bucketA;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-serve-sites-'));
  bucketA = `foliwake-test-serve-a-${randomBytes(3).toString('hex')}`;
  await ensureBucket(createS3Store({ ...STORE, bucket: bucketA }));
  const site = (id, endpoint, bucket, extra = {}) => ({
    id, code: { root: `./${id}`, repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}-content` } }],
    storage: { endpoint, bucket }, stateDir: `./state/${id}`,
    liveHosts: [`${id}.localhost`], previewBaseHost: `preview.${id}.localhost`, ...extra,
  });
  await writeFile(path.join(dir, 'foliwake.config.json'), JSON.stringify({ version: 1, sites: [
    site('a', 'http://127.0.0.1:8333', bucketA, { previewTokenEnv: 'A_PREVIEW_TOKEN' }),
    site('b', 'http://127.0.0.1:1', 'foliwake-test-unreachable'),
  ] }));
});
after(async () => {
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); });
  await deleteTestBucket({ ...STORE, bucket: bucketA }).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

test('serve all starts with preview credentials and an unreachable site; only that site is unavailable', async () => {
  const env = { ...process.env, A_PREVIEW_TOKEN: TOKEN, NODE_NO_WARNINGS: '1' };
  child = spawn(process.execPath, [CLI, 'serve', 'all', '--live-port', '0', '--preview-port', '0', '--config', path.join(dir, 'foliwake.config.json')], { cwd: os.tmpdir(), env });
  const ports = await new Promise((resolve, reject) => {
    let out = '';
    const collect = (chunk) => {
      out += chunk;
      const live = /^Live\s+a\s+http:\/\/a\.localhost:(\d+)\//m.exec(out);
      const preview = /^Preview\s+a\s+http:\/\/preview\.a\.localhost:(\d+)\//m.exec(out);
      if (live && preview) resolve({ live: Number(live[1]), preview: Number(preview[1]) });
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('exit', (code) => reject(new Error(`serve exited with ${code}:\n${out}`)));
  });
  // Site A: live is served (no published site yet → 404, not a startup failure).
  assert.equal((await get(ports.live, '/help', 'a.localhost')).status, 404);
  // Site A preview requires its credentials; live never asks for them.
  assert.equal((await get(ports.preview, '/help', 'preview.a.localhost')).status, 401);
  const auth = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
  assert.notEqual((await get(ports.preview, '/help', 'preview.a.localhost', auth)).status, 401);
  // Site B: its store is unreachable → controlled 503, no fallback to A.
  const b = await get(ports.live, '/help', 'b.localhost');
  assert.equal(b.status, 503);
  assert.equal(b.headers['cache-control'], 'no-store');
  assert.equal(b.headers['x-foliwake-site'], 'b');
});

// Helpers for multi-site context tests: two synthetic sites with
// the same page id/path (/help) and branch names, each with its own small Git
// code checkout, its own content directory (outside the checkout), bucket and
// state directory, resolved through the real project configuration loader.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AwsClient } from 'aws4fetch';

import { loadProjectConfig } from '../../dist/sites/config.js';
import { REPO, commitCode, git, gitInit, helpPage } from './helpers.js';

export { git, helpPage };

/**
 * Creates a project with sites `ids` (default a, b). Options:
 *   buckets: { [id]: name }  (default foliwake-test-<id>-<random>)
 *   remotes: { [id]: url }   configured code.repository and the checkout's origin
 *   endpoint                 storage endpoint (default the local SeaweedFS)
 */
export async function makeProject({ ids = ['a', 'b'], buckets = {}, remotes = {}, endpoint = 'http://127.0.0.1:8333', env = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-sites-'));
  const suffix = randomBytes(4).toString('hex');
  const sites = [];
  for (const id of ids) {
    const codeRoot = path.join(root, `${id}-frontend`);
    const contentRoot = path.join(root, `${id}-content`);
    await mkdir(codeRoot, { recursive: true });
    for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(REPO, sub), path.join(codeRoot, sub), { recursive: true });
    // Different styles per site, so the two code releases differ.
    const css = path.join(codeRoot, 'styles', 'styles.css');
    await writeFile(css, `${await readFile(css, 'utf8')}\n/* site ${id} */\n`);
    gitInit(codeRoot);
    if (remotes[id]) git(codeRoot, 'remote', 'add', 'origin', remotes[id]);
    commitCode(codeRoot, `site ${id} code`);
    await cp(path.join(REPO, 'content'), contentRoot, { recursive: true });
    await writeFile(path.join(contentRoot, 'help.md'), helpPage(`Help for site ${id.toUpperCase()}.`));
    sites.push({
      id,
      code: { root: `./${id}-frontend`, repository: remotes[id] ?? null, defaultBranch: 'main' },
      sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}-content` } }],
      storage: { endpoint, bucket: buckets[id] ?? `foliwake-test-${id}-${suffix}` },
      stateDir: `./state/${id}`,
      liveHosts: [`${id}.localhost`],
      previewBaseHost: `preview.${id}.localhost`,
    });
  }
  const file = path.join(root, 'foliwake.config.json');
  await writeFile(file, JSON.stringify({ version: 1, sites }, null, 2));
  const project = await loadProjectConfig({ file, env: { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: '20', ...env } });
  return { root, file, project, site: (id) => project.sites.get(id), cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Commits a CSS change on `branch` in a site's checkout and returns to main. */
export function commitFeature(codeRoot, branch, marker) {
  git(codeRoot, 'checkout', '-q', '-b', branch);
  const css = path.join(codeRoot, 'styles', 'styles.css');
  execFileSync('sh', ['-c', `printf '\\n/* %s */\\n' "$1" >> "$2"`, 'sh', marker, css]);
  const sha = commitCode(codeRoot, `feature ${marker}`);
  git(codeRoot, 'checkout', '-q', 'main');
  return sha;
}

/** Every key and its bytes in a memory store (key → sha256 hex). */
export async function memorySnapshot(store) {
  const out = {};
  for (const key of store.keys()) out[key] = digest((await store.get(key)).body);
  return out;
}

export const writesIn = (store, from = 0) => store.log.slice(from).filter(([op]) => op === 'putCreateOnly' || op === 'putIfMatch');

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Every file below `dir` (relative path → sha256), or {} when it is missing. */
export async function dirSnapshot(dir) {
  const out = {};
  async function walk(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out[path.relative(dir, full)] = digest(await readFile(full));
    }
  }
  await walk(dir);
  return out;
}

/** Every key and its bytes in an S3 bucket (ListObjectsV2 + GET). */
export async function s3Snapshot({ endpoint, bucket, region, accessKeyId, secretAccessKey }) {
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region, retries: 0 });
  const base = `${endpoint.replace(/\/+$/, '')}/${encodeURIComponent(bucket)}`;
  const out = {};
  let continuation = null;
  for (let page = 0; page < 1000; page += 1) {
    const url = new URL(base);
    url.searchParams.set('list-type', '2');
    if (continuation) url.searchParams.set('continuation-token', continuation);
    const res = await fetch(await client.sign(url.toString(), { method: 'GET' }));
    const xml = await res.text();
    if (res.status !== 200) throw new Error(`list ${bucket}: HTTP ${res.status}`);
    for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) {
      const key = match[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
      const object = await fetch(await client.sign(`${base}/${key.split('/').map(encodeURIComponent).join('/')}`, { method: 'GET', headers: { 'Accept-Encoding': 'identity' } }));
      out[key] = digest(Buffer.from(await object.arrayBuffer()));
    }
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml);
    if (/<IsTruncated>true<\/IsTruncated>/.test(xml) && next) continuation = next[1];
    else break;
  }
  return out;
}

// `foliwake create` end to end, through the real CLI: create a project in a temporary
// folder, then (1) its own tests pass, (2) `page check` is clean, (3) `foliwake dev`
// with the generated configuration serves the demo pages with their blocks, and
// (4) `code prepare` makes a code release from the first commit, on a fresh
// `foliwake-test-*` bucket of the local store. Store part: FOLIWAKE_SKIP_STORE=1 skips it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createTestBucket, s3Environment } from '../store/helpers.js';
import { CLI, git, workspace } from './helpers.js';

/**
 * The generated site entry as a server would hold it: create-foliwake writes a local project (no storage, state
 * folder or hosts), so the store, the state folder and the hosts a server needs are added here.
 */
function serverSite(generated, { dir, stateDir, bucket }) {
  const settings = { root: path.join(dir, 'content') };
  const content = { id: 'content', plugin: 'local-markdown', owns: ['/'], settings };
  const storage = { endpoint: bucket.config.endpoint, bucket: bucket.config.bucket };
  const hosts = { liveHosts: [`${generated.id}.localhost`], previewBaseHost: `preview.${generated.id}.localhost` };
  return { ...generated, code: { root: dir, repository: null }, sources: [content], stateDir, storage, ...hosts };
}

describe('foliwake create, end to end', () => {
  let w;
  const projects = {};
  const cli = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, env: w.env, encoding: 'utf8' });

  before(async () => {
    w = await workspace();
    for (const template of ['minimal', 'examples']) {
      const created = cli(w.cwd, 'create', template, '--template', template, '--site', `e2e-${template}`);
      assert.equal(created.status, 0, created.stderr + created.stdout);
      projects[template] = path.join(w.cwd, template);
    }
  });
  after(() => w?.remove());

  test('the generated tests and `page check` pass in both templates', () => {
    for (const [template, dir] of Object.entries(projects)) {
      const tests = spawnSync(process.execPath, ['--test', 'tests/*.test.mjs'], { cwd: dir, env: w.env, encoding: 'utf8' });
      assert.equal(tests.status, 0, `${template}: ${tests.stdout}`);
      assert.match(tests.stdout, /# fail 0/);
      const check = cli(dir, 'page', 'check'); // finds ./foliwake.config.json
      assert.equal(check.status, 0, check.stdout + check.stderr);
      assert.match(check.stdout, /page\(s\) checked: 0 error\(s\), 0 warning\(s\)\./);
      assert.equal(git(dir, w.env, 'status', '--porcelain'), '', `${template}: checking leaves the tree clean (.foliwake/ is ignored)`);
    }
  });

  test('`foliwake dev` serves the demo pages with their blocks and the generated descriptor', async () => {
    const dir = projects.examples;
    const child = spawn(process.execPath, [CLI, 'dev', '--port', '0'], { cwd: dir, env: w.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      let output = '';
      const origin = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`dev did not start: ${output}`)), 20_000);
        child.stderr.on('data', (chunk) => (output += chunk));
        child.stdout.on('data', (chunk) => {
          output += chunk;
          const url = /Working files: (http:\/\/127\.0\.0\.1:\d+)\//.exec(output)?.[1];
          if (url) {
            clearTimeout(timer);
            resolve(url);
          }
        });
      });
      const home = await (await fetch(`${origin}/`)).text();
      assert.match(home, /<h1[^>]*>Your Foliwake site is running<\/h1>/);
      // The welcome page's logo is a content image: served by the media pipeline.
      const logo = /<img src="(\/media\/images\/foliwake-logo\.png[^"]*)"[^>]* alt="Foliwake"[^>]*>/.exec(home);
      assert.ok(logo, 'the logo on the welcome page');
      const image = await fetch(`${origin}${logo[1].replace(/&amp;/g, '&')}`);
      assert.equal(image.status, 200);
      assert.match(image.headers.get('content-type'), /^image\//);
      await image.arrayBuffer();
      assert.match(home, /data-component="note"/);
      assert.match(home, /data-component="steps"/);
      assert.match(home, /<section data-section/);
      const blocks = await (await fetch(`${origin}/blocks`)).text();
      assert.match(blocks, /data-component="quiz"/);
      assert.match(blocks, /data-correct="true"/);
      const descriptor = await (await fetch(`${origin}/components/components.json`)).json();
      assert.deepEqual(descriptor.components.quiz, { css: true, js: true, ui: { en: { right: 'right', wrong: 'not right' } } }, 'the block labels for its init (meta.ui)');
      assert.deepEqual(descriptor.components.steps, { css: true, js: false });
      const loader = await fetch(`${origin}/scripts/components.js`);
      assert.equal(loader.status, 200);
    } finally {
      child.kill('SIGINT');
      await exited;
    }
  });

  const skip = process.env.FOLIWAKE_SKIP_STORE === '1' ? 'FOLIWAKE_SKIP_STORE=1' : false;
  test('the first `code prepare` makes release 1 and the next one a code release, both from the first commit (local store, test buckets)', { skip }, async () => {
    for (const [template, dir] of Object.entries(projects)) {
      const bucket = await createTestBucket(await s3Environment());
      try {
        // A configuration outside the project (as on a server), so the generated one stays as it is.
        const generated = JSON.parse(await readFile(path.join(dir, 'foliwake.config.json'), 'utf8'));
        const site = serverSite(generated.sites[0], { dir, stateDir: path.join(w.dir, `state-${template}`), bucket });
        const file = path.join(w.dir, `server-${template}.json`);
        await writeFile(file, JSON.stringify({ version: 1, sites: [site] }, null, 2));
        const sha = git(dir, w.env, 'rev-parse', 'HEAD');
        const init = cli(dir, 'code', 'prepare', '--config', file);
        assert.equal(init.status, 0, `${template} release 1: ${init.stderr}${init.stdout}`);
        const prepared = cli(dir, 'code', 'prepare', '--config', file, '--json');
        assert.equal(prepared.status, 0, `${template} code prepare: ${prepared.stderr}${prepared.stdout}`);
        const answer = JSON.stringify(JSON.parse(prepared.stdout));
        assert.match(JSON.parse(prepared.stdout).result.codeRelease, /^cd_[0-9a-f]{64}$/, `${template}: a code release id`);
        assert.ok(answer.includes(`git:${sha}`), `${template}: captured from the first commit ${sha}: ${answer}`);
      } finally {
        await bucket.cleanup();
      }
    }
  });
});

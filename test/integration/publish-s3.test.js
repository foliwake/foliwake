// End to end against the real local store (SeaweedFS via Docker):
// CLI init/publish/rollback/status, origin `serve`, and a crash right after the
// commit point recovered by a fresh publisher (AC4). Each run uses its own bucket.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { createPublisher } from '../../dist/publish/index.js';
import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { writeSiteConfig } from '../helpers/site-config.js';
import { deleteTestBucket } from '../store/helpers.js';
import { PROJECT_ROOT, createWorkspace } from './helpers.js';

const run = promisify(execFile);
const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' ? 'FOLIWAKE_SKIP_STORE=1: real-store tests skipped' : false;

describe('publication against SeaweedFS', { skip }, () => {
  let workspace;
  let env;
  let config;

  async function cli(...args) {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { cwd: workspace.cwd, env });
      return { code: 0, stdout, stderr };
    } catch (error) {
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  }

  async function startServe(target = 'live') {
    const label = target === 'live' ? 'Live' : 'Preview';
    const child = spawn(process.execPath, [CLI, 'serve', target, '--port', '0'], { cwd: workspace.cwd, env });
    const origin = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
        const match = out.match(new RegExp(`^${label}\\s+local\\s+(http://(?:127\\.0\\.0\\.1|localhost):\\d+)`, 'm'));
        if (match) resolve(match[1]);
      });
      child.on('exit', (code) => reject(new Error(`serve exited with ${code}: ${out}`)));
    });
    return { origin, stop: () => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGTERM'); }) };
  }

  before(async () => {
    workspace = await createWorkspace();
    env = {
      ...process.env,
      FOLIWAKE_SETTLE_DELAY_MS: '50',
      NODE_NO_WARNINGS: '1',
    };
    const written = await writeSiteConfig(workspace.cwd, { bucket: `foliwake-test-it-${randomBytes(4).toString('hex')}`, env });
    env.FOLIWAKE_CONFIG = written.file;
    config = written.config;
    try {
      await ensureBucket(createS3Store(config.store));
    } catch (error) {
      throw new Error(`The local store is not reachable at ${config.store.endpoint}. Start it with \`pnpm store:up\` (or set FOLIWAKE_SKIP_STORE=1). Cause: ${error.message}`);
    }
  });

  after(async () => {
    if (config) await deleteTestBucket(config.store);
    await workspace?.remove();
  });

  test('release 1 (the first code prepare), publish and serve the demo site', async () => {
    const init = await cli('code', 'prepare', '--json');
    assert.equal(init.code, 0, init.stdout + init.stderr);
    const first = JSON.parse(init.stdout);
    assert.deepEqual([first.kind, first.state, first.result.state, first.result.generation], ['code.prepare', 'succeeded', 'done', 1], 'release 1');

    // On a site with a live release, code prepare only prepares: live stays release 1.
    const again = await cli('code', 'prepare', '--json');
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.deepEqual([JSON.parse(again.stdout).result.siteRelease, JSON.parse(again.stdout).delivery], [null, undefined], 'only prepared: no release, nothing to deliver');

    const removed = await cli('init');
    assert.notEqual(removed.code, 0, '`foliwake init` is gone');
    assert.match(removed.stderr, /command init not found/i);

    const publish = await cli('publish', 'home', 'questions', 'help', '--wait');
    assert.equal(publish.code, 0, publish.stdout + publish.stderr);
    assert.match(publish.stdout, /^Validating home, questions, help…$/m);
    assert.match(publish.stdout, /^Published home, questions, help → release 2 \(sr_[0-9a-f]+\)$/m);
    assert.match(publish.stdout, /^ {2}http:\/\/127\.0\.0\.1:\d+\/questions$/m);
    assert.match(publish.stdout, /^No cache is configured: nothing to refresh\.$/m);

    const serve = await startServe();
    try {
      for (const pathname of ['/', '/questions', '/help']) {
        const res = await fetch(serve.origin + pathname);
        assert.equal(res.status, 200, pathname);
        assert.match(await res.text(), /data-env="live"/);
      }
      const html = await (await fetch(serve.origin + '/')).text();
      const media = html.match(/src="(\/media\/[^"]+)"/)[1];
      assert.equal((await fetch(serve.origin + media)).status, 200);
    } finally {
      await serve.stop();
    }
  });

  test('an invalid selected page fails without changing the live site', async () => {
    const before = JSON.parse((await cli('site', 'status', '--json')).stdout).live.generation;
    await workspace.replace('content/questions.md', 'name: accordion\n', 'name: accordion\ncolour: red\n');
    try {
      const result = await cli('publish', 'questions');
      assert.equal(result.code, 1);
      assert.match(result.stdout, /COMPONENT_FIELD_UNKNOWN/);
      assert.equal(JSON.parse((await cli('site', 'status', '--json')).stdout).live.generation, before);
    } finally {
      await workspace.replace('content/questions.md', 'colour: red\n', '');
    }
  });

  test('a crash right after the commit point is recovered by a fresh publisher (AC4)', async () => {
    const store = createS3Store(config.store);
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Can I study on a plane?');

    const crashing = await createPublisher({
      store, dbPath: config.dbPath, cwd: workspace.cwd, site: config.site, settleDelayMs: 50,
      hooks: { afterCas: async () => { throw new Error('simulated crash after CAS'); } },
    });
    await assert.rejects(crashing.publish({ pages: ['questions'], requestedBy: 'test' }), /simulated crash/);
    crashing.close();

    // The commit is already authoritative in the store.
    const serve = await startServe();
    try {
      assert.match(await (await fetch(serve.origin + '/questions')).text(), /Can I study on a plane\?/);
    } finally {
      await serve.stop();
    }

    const recover = await cli('operation', 'recover', '--wait', '--yes', '--json');
    assert.equal(recover.code, 0, recover.stdout + recover.stderr);
    const status = JSON.parse((await cli('site', 'status', '--json')).stdout);
    assert.equal(status.pendingInvalidations, 0);
    const op = status.operations.find((o) => o.kind === 'content_publish' && o.pages?.includes('questions') && o.state === 'done');
    assert.ok(op, JSON.stringify(status.operations, null, 2));
    assert.equal(status.operations.filter((o) => ['commit_pending', 'commit_unknown'].includes(o.state)).length, 0);
  });

  test('preview shows a draft on its own listener while live is unchanged', async () => {
    await workspace.replace('content/help.md', 'We are here to help', 'Preview-only help text');
    try {
      const result = await cli('preview', 'help', '--json');
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.deepEqual([JSON.parse(result.stdout).kind, JSON.parse(result.stdout).state], ['preview', 'done']);

      const preview = await startServe('preview');
      const live = await startServe('live');
      try {
        const draft = await fetch(preview.origin + '/help');
        assert.equal(draft.headers.get('cache-control'), 'no-store, private');
        const html = await draft.text();
        assert.match(html, /Preview-only help text/);
        const media = [...html.matchAll(/(?:src|srcset)="([^"]+)"/g)].flatMap((m) => m[1].split(',').map((c) => c.trim().split(/\s+/)[0]));
        for (const url of media) assert.equal((await fetch(preview.origin + url)).status, 200, url);
        assert.doesNotMatch(await (await fetch(live.origin + '/help')).text(), /Preview-only help text/);
      } finally {
        await preview.stop();
        await live.stop();
      }
    } finally {
      await workspace.replace('content/help.md', 'Preview-only help text', 'We are here to help');
    }
  });

  test('a default preview names the invalid pages it left out', async () => {
    await workspace.replace('content/help.md', 'name: hero\n', 'name: hero\ncolour: red\n');
    try {
      const result = await cli('preview');
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /^Preview updated → release \d+/m);
      assert.match(result.stdout, /^1 page\(s\) left out of the preview\b.*\n\s+Help\s+\(help\.md\)/m);
    } finally {
      await workspace.replace('content/help.md', 'colour: red\n', '');
    }
  });

  test('rollback makes the earlier release live again', async () => {
    const status = JSON.parse((await cli('site', 'status', '--json')).stdout);
    const first = status.operations.find((o) => o.kind === 'content_publish' && o.pages?.length === 3);
    const target = first.site_release ?? first.siteRelease;
    const result = await cli('release', 'rollback', target, '--expect', status.live.site_release, '--yes', '--json');
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual([JSON.parse(result.stdout).kind, JSON.parse(result.stdout).state, JSON.parse(result.stdout).delivery.state], ['rollback', 'succeeded', 'not_required']);
    const serve = await startServe();
    try {
      assert.match(await (await fetch(serve.origin + '/questions')).text(), /Can I study offline\?/);
    } finally {
      await serve.stop();
    }
  });
});

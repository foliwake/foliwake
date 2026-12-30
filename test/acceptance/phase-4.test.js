// The code release demo, automated with
// the real CLI and store: code A live, code B prepared on a feature branch and
// previewed over shared draft content, promoted explicitly, then code-only rollback.
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { branchLabel } from '@foliwake/release-formats/branches';
import { SKIP_STORE, createAcceptanceEnv } from './helpers.js';

// GET with an explicit Host header (branch previews use <label>.localhost).
function get(base, pathname, host) {
  const url = new URL(pathname, base);
  return new Promise((resolve, reject) => {
    http
      .get({ host: url.hostname, port: url.port, path: url.pathname, headers: host ? { Host: host } : {} }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on('error', reject);
  });
}
const codeIdOf = (html) => /\/code\/(cd_[0-9a-f]{64})\//.exec(html)?.[1];

describe('code release demo', { skip: SKIP_STORE }, () => {
  let acc;
  let servers;
  let live;
  let preview;
  const port = () => new URL(preview).port;
  let codeA;
  let codeB;
  let savedLiveA;

  before(async () => {
    acc = await createAcceptanceEnv();
  });

  after(async () => {
    await servers?.stop();
    await acc?.dispose();
  });

  test('1. live site with code A; a saved HTML response references A', async () => {
    assert.equal((await acc.cliJson('code', 'prepare')).result.state, 'done');
    assert.equal((await acc.cliJson('publish', 'home', 'questions', 'help', '--wait')).state, 'done');
    servers = await acc.start(['serve', 'all', '--live-port', '0', '--preview-port', '0'], ['Live', 'Preview']);
    ({ Live: live, Preview: preview } = servers.urls);
    savedLiveA = (await get(live, '/')).body;
    codeA = codeIdOf(savedLiveA);
    assert.ok(codeA);
    const bootstrapped = await acc.cliJson('branch', 'bootstrap');
    assert.equal(bootstrapped.kind, 'branches.bootstrap');
    assert.deepEqual([bootstrapped.state, bootstrapped.result.state, bootstrapped.result.codeRelease], ['succeeded', 'done', codeA]);
    assert.equal((await acc.cliJson('branch', 'bootstrap')).result.state, 'noop', 'once only');
    assert.equal((await acc.cliJson('preview')).state, 'done');
  });

  test('2. code B on feature/hero: prepared and previewed; live and main stay on A', async () => {
    await acc.workspace.git('checkout', '-q', '-b', 'feature/hero');
    await acc.workspace.write('components/hero/hero.css', `${await acc.workspace.read('components/hero/hero.css')}\n.hero { outline: 2px dashed; }\n`);
    const sha = await acc.workspace.commit('Hero outline (code B)');
    await acc.workspace.git('checkout', '-q', 'main');

    const contentBefore = (await acc.cliJson('site', 'status')).live.content_release;
    const missing = await acc.cli('branch', 'update', 'feature/hero', '--rev', 'feature/hero');
    assert.equal(missing.code, 2, 'a branch write names what it expects');
    assert.match(missing.stderr, /--expect <sel_…\|none>.*--latest-selection.*--sequence/s);
    const operation = await acc.cliJson('branch', 'update', 'feature/hero', '--rev', 'feature/hero', '--expect', 'none');
    assert.equal(operation.kind, 'branches.update');
    assert.equal(operation.state, 'succeeded');
    assert.deepEqual(operation.steps, [{ name: 'prepare', state: 'succeeded' }, { name: 'select', state: 'succeeded' }]);
    const updated = operation.result;
    assert.equal(updated.state, 'done');
    assert.equal(updated.sourceRevision, `git:${sha}`);
    assert.equal(updated.prepared.codeRelease, updated.codeRelease);
    codeB = updated.codeRelease;
    assert.notEqual(codeB, codeA);

    const feature = await get(preview, '/', `${branchLabel('feature/hero')}.localhost:${port()}`);
    assert.equal(feature.status, 200);
    assert.equal(codeIdOf(feature.body), codeB);
    assert.equal(codeIdOf((await get(preview, '/')).body), codeA, 'main preview keeps code A');
    assert.equal(codeIdOf((await get(live, '/')).body), codeA, 'live keeps code A');
    assert.equal((await acc.cliJson('site', 'status')).live.content_release, contentBefore, 'no content change');
  });

  test('3. a draft edit appears in every branch preview with its own code; live unchanged', async () => {
    await acc.workspace.replace('content/index.md', 'title: Learn at your own pace', 'title: Draft headline for review');
    assert.equal((await acc.cliJson('preview', 'home')).state, 'done');
    const host = `${branchLabel('feature/hero')}.localhost:${port()}`;
    for (const [label, page, code] of [['main', await get(preview, '/'), codeA], ['feature/hero', await get(preview, '/', host), codeB]]) {
      assert.match(page.body, /Draft headline for review/, label);
      assert.equal(codeIdOf(page.body), code, label);
      assert.equal(page.headers['cache-control'], 'no-store, private');
    }
    assert.doesNotMatch((await get(live, '/')).body, /Draft headline/);
    const unknown = await get(preview, '/', `${branchLabel('feature/nope')}.localhost:${port()}`);
    assert.equal(unknown.status, 404, 'unknown branch never falls back to main');
    const twin = await get(preview, '/', `${branchLabel('feature-hero')}.localhost:${port()}`);
    assert.equal(twin.status, 404, 'feature-hero is a different branch from feature/hero');
  });

  test('4. preview-only code B is not served by the live listener', async () => {
    const featurePage = (await get(preview, '/', `${branchLabel('feature/hero')}.localhost:${port()}`)).body;
    const css = /href="(\/code\/cd_[0-9a-f]{64}\/[^"]+)"/.exec(featurePage)[1];
    assert.equal((await get(preview, css, `${branchLabel('feature/hero')}.localhost:${port()}`)).status, 200);
    assert.equal((await get(live, css)).status, 404);
    assert.equal((await get(live, css, `${branchLabel('feature/hero')}.localhost`)).status, 404, 'spoofed branch host on live');
  });

  test('5. dirty release inputs are refused without changing live', async () => {
    await acc.workspace.write('styles/styles.css', `${await acc.workspace.read('styles/styles.css')}\n/* uncommitted */\n`);
    try {
      const result = await acc.cli('code', 'prepare');
      assert.equal(result.code, 1);
      assert.match(result.stdout + result.stderr, /CODE_INPUTS_DIRTY/);
      assert.equal(codeIdOf((await get(live, '/')).body), codeA);
    } finally {
      await acc.workspace.git('checkout', '--', 'styles/styles.css');
    }
  });

  test('6. promoting B changes live code only; the saved A page still loads A', async () => {
    const before = await acc.cliJson('site', 'status');
    const stale = await acc.cli('code', 'release', codeB, '--expect', `sr_${'0'.repeat(32)}`, '--json');
    assert.equal(stale.code, 1);
    assert.equal(JSON.parse(stale.stdout).error.code, 'PUBLISH_SUPERSEDED');
    assert.equal((await acc.cliJson('site', 'status')).live.code_release, codeA, 'a refused release changes nothing');
    const promoted = await acc.cliJson('code', 'release', codeB, '--expect', before.live.site_release);
    assert.equal(promoted.kind, 'code.release');
    assert.deepEqual([promoted.state, promoted.result.state], ['succeeded', 'done']);
    const after = await acc.cliJson('site', 'status');
    assert.equal(after.live.content_release, before.live.content_release, 'content release preserved');
    assert.equal(after.live.code_release, codeB);
    const fresh = (await get(live, '/')).body;
    assert.equal(codeIdOf(fresh), codeB);
    assert.doesNotMatch(fresh, /Draft headline/, 'drafts were not promoted');
    for (const url of [...savedLiveA.matchAll(/(?:href|src)="(\/code\/[^"]+)"/g)].map((m) => m[1])) {
      assert.equal((await get(live, url)).status, 200, `old page asset ${url}`);
    }
  });

  test('7. content edit C, then code-only rollback to A keeps C', async () => {
    assert.equal((await acc.cliJson('publish', 'home', '--wait')).state, 'done');
    assert.match((await get(live, '/')).body, /Draft headline for review/);
    const rolled = await acc.cliJson('code', 'rollback', codeA, '--latest-live', '--yes');
    assert.equal(rolled.kind, 'code.rollback');
    assert.deepEqual([rolled.state, rolled.result.state], ['succeeded', 'done']);
    const page = (await get(live, '/')).body;
    assert.equal(codeIdOf(page), codeA);
    assert.match(page, /Draft headline for review/, 'content C stays live');
  });

  test('8. branch list and history are readable', async () => {
    const list = await acc.cli('branch', 'list');
    assert.equal(list.code, 0);
    assert.match(list.stdout, /^main \(default\)/m);
    assert.match(list.stdout, new RegExp(`^feature/hero\\s+${codeB}`, 'm'));
    const show = await acc.cli('branch', 'history', 'feature/hero');
    assert.match(show.stdout, new RegExp(codeB));
  });

  // Frontend branch previews: the
  // readable host, then `branch delete` through the CLI.
  test('9. feature/hero owns feature-hero.localhost; branch delete stops both hosts and keeps the code', async () => {
    const readable = `feature-hero.localhost:${port()}`;
    const labelled = `${branchLabel('feature/hero')}.localhost:${port()}`;
    assert.equal(codeIdOf((await get(preview, '/', readable)).body), codeB);
    const rows = await acc.cliJson('branch', 'list');
    const row = rows.find((r) => r.branch === 'feature/hero');
    assert.equal(row.host, 'feature-hero');
    assert.match(row.readableUrl, /^http:\/\/feature-hero\.localhost:\d+\/$/);
    const list = await acc.cli('branch', 'list');
    assert.match(list.stdout, /feature\/hero\s.*http:\/\/feature-hero\.localhost:\d+\/ \(also http:\/\/feature-hero--[0-9a-f]{8}\.localhost/);

    const wrong = await acc.cli('branch', 'delete', 'feature/hero', '--expect', 'none', '--json');
    assert.equal(wrong.code, 1);
    assert.equal(JSON.parse(wrong.stdout).error.code, 'BRANCH_CONFLICT', 'not the selection the caller saw');
    assert.equal(codeIdOf((await get(preview, '/', readable)).body), codeB, 'a refused delete changes nothing');
    const deleted = await acc.cli('branch', 'delete', 'feature/hero', '--expect', row.selection);
    assert.equal(deleted.code, 0, deleted.stderr);
    assert.match(deleted.stdout, /no longer previewed/);
    assert.match(deleted.stdout, new RegExp(`Its code ${codeB}`));
    assert.equal((await get(preview, '/', readable)).status, 404);
    assert.equal((await get(preview, '/', labelled)).status, 404);
    assert.match((await acc.cli('branch', 'list')).stdout, /^feature\/hero\s+\S+\s+\S+\s+deleted /m);
    assert.equal((await acc.cli('branch', 'delete', 'main', '--latest-selection')).code, 1, 'the default branch is protected');
  });
});

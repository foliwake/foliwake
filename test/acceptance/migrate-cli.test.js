// `migration prepare`, `migration commit` and `release rollback`, through the real CLI and the local store.
// The default change uses the same path as a contract change; test/publish/migration.test.js
// starts from a contract 1 site.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { CLI, ROOT } from '../admin/helpers.js';
import { deleteTestBucket, s3Environment } from '../store/helpers.js';
import { SKIP_STORE, createAcceptanceEnv } from './helpers.js';

const run = promisify(execFile);

const page = (text) => `---\nid: about\npath: /about\ntitle: About\n---\n# About\n\n${text}\n\n---\n\nNext\n`;

describe('whole-site migration from the command line', { skip: SKIP_STORE }, () => {
  let env;
  before(async () => {
    env = await createAcceptanceEnv();
    await writeFile(path.join(env.workspace.cwd, 'content', 'about.md'), page('Text.'));
  });
  after(() => env?.dispose());

  test('prepare, review, commit, roll back', async () => {
    const init = await env.cliJson('code', 'prepare');
    assert.ok(init.result.siteRelease);
    const published = await env.cliJson('publish', 'about');
    const before = published.siteRelease;

    await writeFile(path.join(env.workspace.cwd, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
    await env.workspace.git('add', 'site.yaml');
    await env.workspace.git('commit', '-q', '-m', 'default dialect');
    const code = (await env.cliJson('code', 'prepare')).result.codeRelease;

    const promoted = await env.cli('code', 'release', code, '--latest-live');
    assert.equal(promoted.code, 1);
    assert.match(`${promoted.stdout}${promoted.stderr}`, /AUTHORING_DEFAULT_CHANGED/);

    const usage = await env.cli('migration', 'prepare');
    assert.notEqual(usage.code, 0);
    const prepared = await env.cli('migration', 'prepare', code);
    assert.equal(prepared.code, 0, `${prepared.stdout}${prepared.stderr}`);
    const release = /\((sr_[0-9a-f]{32})/.exec(prepared.stdout)?.[1];
    assert.ok(release, prepared.stdout);
    assert.match(prepared.stdout, new RegExp(`migration commit --expect ${release}@${code}`));
    const waiting = await env.cliJson('site', 'status');
    assert.equal(waiting.codeRollout.pending.codeRelease, code);
    assert.equal(waiting.codeRollout.pending.previewRelease, release);

    const stale = await env.cli('migration', 'commit', '--expect', `${release}@cd_${'0'.repeat(64)}`);
    assert.equal(stale.code, 1, 'another code than the reviewed one is refused');
    assert.match(`${stale.stdout}${stale.stderr}`, /PUBLISH_CODE_CHANGED/);
    const committed = await env.cli('migration', 'commit', '--expect', `${release}@${code}`);
    assert.equal(committed.code, 0, `${committed.stdout}${committed.stderr}`);
    assert.match(committed.stdout, new RegExp(`release rollback ${before} --expect sr_`));
    const status = await env.cliJson('site', 'status');
    assert.equal(status.live.code_release, code);

    const again = await env.cli('migration', 'commit', '--expect', `${release}@${code}`);
    assert.equal(again.code, 1, 'the reviewed pair is not committed twice');

    const now = await env.cliJson('site', 'status');
    assert.equal(now.codeRollout.pending, null, 'the released code waits no more');
    assert.equal(now.codeRollout.rollbackTo, before);
    // With --json: the text form of this refusal exits 2 since the command line compares both releases first.
    const refused = await env.cli('release', 'rollback', before, '--expect', before, '--yes', '--json');
    assert.equal(refused.code, 1, 'a rollback that saw another live release is refused');
    assert.match(JSON.parse(refused.stdout).error.message, /The releases changed\. Nothing was changed\./);
    assert.equal((await env.cliJson('site', 'status')).live.site_release, now.live.site_release);
    const back = await env.cliJson('release', 'rollback', before, '--expect', now.live.site_release, '--yes');
    assert.ok(back.result.siteRelease);
    assert.notEqual((await env.cliJson('site', 'status')).live.code_release, code);
  });
});

describe('a site with connected sources on its way to a new default', { skip: SKIP_STORE }, () => {
  let dir;
  let file;
  let bucket;
  let storeConfig;
  let processEnv;

  const cli = async (...args) => {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args, '--config', file, '--site', 'p'], { cwd: os.tmpdir(), env: processEnv });
      return { code: 0, output: `${stdout}${stderr}`, stdout };
    } catch (error) {
      return { code: error.code, output: `${error.stdout ?? ''}${error.stderr ?? ''}`, stdout: error.stdout ?? '' };
    }
  };
  const ok = async (...args) => {
    const result = await cli(...args);
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.output}`);
    return result;
  };
  const inFrontend = (...args) => run('git', args, { cwd: path.join(dir, 'frontend') });
  const lesson = (body) => `---\nid: lesson\npath: /lessons/lesson\ntitle: Lesson\n---\n${body}# Lesson\n`;
  const writeLesson = (body) => writeFile(path.join(dir, 'lessons', 'lesson.md'), lesson(body));

  before(async () => {
    storeConfig = (await s3Environment()).config;
    dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'migrate-sources-')));
    const frontend = path.join(dir, 'frontend');
    for (const part of ['components', 'scripts', 'styles']) await cp(path.join(ROOT, part), path.join(frontend, part), { recursive: true });
    await inFrontend('init', '-q', '-b', 'main');
    await inFrontend('config', 'user.name', 'Acceptance');
    await inFrontend('config', 'user.email', 'acceptance@example.invalid');
    await inFrontend('add', '-A');
    await inFrontend('commit', '-q', '-m', 'frontend');
    await mkdir(path.join(dir, 'content'));
    await mkdir(path.join(dir, 'lessons'));
    await writeFile(path.join(dir, 'content', 'index.md'), '---\nid: home\npath: /\ntitle: Home\n---\n# Home\n');
    await writeLesson('');
    bucket = `foliwake-test-migrate-${randomBytes(4).toString('hex')}`;
    file = path.join(dir, 'foliwake.config.json');
    const sources = [
      { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
      { id: 'lessons', plugin: 'local-markdown', owns: ['/lessons'], settings: { root: './lessons' } },
    ];
    const site = { id: 'p', code: { root: './frontend', repository: null }, storage: { endpoint: storeConfig.endpoint, bucket }, stateDir: './state/p', liveHosts: ['p.localhost'], previewBaseHost: 'preview.p.localhost', sources };
    await writeFile(file, JSON.stringify({ version: 1, sites: [site] }));
    processEnv = { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: '50', NODE_NO_WARNINGS: '1' };
    for (const name of Object.keys(processEnv)) if (/^FOLIWAKE_(S3_BUCKET|STATE_DIR|DB|CONFIG)$/.test(name)) delete processEnv[name];
  });
  after(async () => {
    await deleteTestBucket({ ...storeConfig, bucket }).catch(() => {});
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test('a plain sync refuses content of the target code; sync --code accepts it and the migration goes through', async () => {
    await ok('code', 'prepare');
    const synced = JSON.parse((await ok('source', 'sync', '--json')).stdout);
    const lessonPage = synced.result.results.find((row) => row.source === 'lessons').items[0].page_id;
    const previewed = await ok('preview');
    const reviewed = /--expect (sr_[0-9a-f]{32})/.exec(previewed.stdout)?.[1];
    assert.ok(reviewed, previewed.stdout);
    await ok('publish', 'home', lessonPage, '--expect', reviewed);

    await writeFile(path.join(dir, 'frontend', 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
    await inFrontend('add', 'site.yaml');
    await inFrontend('commit', '-q', '-m', 'default dialect');
    const code = JSON.parse((await ok('code', 'prepare', '--json')).stdout).result.codeRelease;
    await writeLesson(':::section-metadata\n\nnote: ![x](missing.png)\n\n:::\n\n');

    const plain = await cli('source', 'sync', '--source', 'lessons', '--verbose');
    assert.equal(plain.code, 1, plain.output);
    assert.match(plain.output, /SOURCE_MEDIA_INCOMPLETE/);

    const unprepared = await cli('source', 'sync', '--source', 'lessons', '--code', `cd_${'0'.repeat(64)}`);
    assert.equal(unprepared.code, 1, unprepared.output);
    assert.match(unprepared.output, /CODE_RELEASE_NOT_PREPARED/);

    const pinned = await ok('source', 'sync', '--source', 'lessons', '--code', code);
    assert.match(pinned.output, /new changes accepted/);
    assert.match(pinned.output, new RegExp(`migration prepare ${code}`));

    const prepared = JSON.parse((await ok('migration', 'prepare', code, '--json')).stdout);
    assert.ok(prepared.siteRelease, JSON.stringify(prepared));
    await ok('migration', 'commit', '--expect', `${prepared.siteRelease}@${code}`);
    await ok('source', 'sync', '--source', 'lessons');
  });
});

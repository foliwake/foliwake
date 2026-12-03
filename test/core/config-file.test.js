// Which project configuration a command uses and the safety of finding one:
//  - --config > FOLIWAKE_CONFIG > ./foliwake.config.json, the last only when this
//    computer trusts the file as it is now (`foliwake config trust`);
//  - an untrusted or unreadable folder file stops the command: nothing is read,
//    no credential is sent, and it never falls back to a signed-in server;
//  - the folder file beats the default sign-in profile; FOLIWAKE_SERVER beats it.
// No store needed: the "store" is a local capture server that records requests.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chooseConfig, folderConfig } from '../../dist/cli/config-file.js';
import { registerLocalRuntime } from '@foliwake/cli/local-runtime';
import { engineRuntime } from '../../dist/cli/engine-runtime.js';

// The engine's server order is the open CLI's (@foliwake/cli) with this engine's runtime registered.
registerLocalRuntime(engineRuntime);
const { chooseTarget } = await import('@foliwake/cli');
/** The engine's choice in the old shape: `{ kind: 'local' }` or `{ kind: 'server', origin }`. */
const resolveTarget = (flags, env, cwd) => {
  const target = chooseTarget({ server: flags.server, config: flags.config }, env, cwd);
  return target === 'local' ? { kind: 'local' } : { kind: 'server', origin: target.origin };
};

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');
let dir;
let home;
let project;
let other;
let empty;
let capture;
const requests = [];

const siteConfig = (id, storage = { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-unused' }) => ({ version: 1, sites: [{ id, code: { root: '.', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], storage, stateDir: './.foliwake', liveHosts: [`${id}.localhost`], previewBaseHost: `preview.${id}.localhost` }] });
const page = '---\nid: home\npath: /\ntitle: Home\n---\n\n# Home\n';

async function makeProject(folder, config) {
  await mkdir(path.join(folder, 'content'), { recursive: true });
  await writeFile(path.join(folder, 'content', 'index.md'), page);
  await mkdir(path.join(folder, 'components', 'note'), { recursive: true });
  await writeFile(path.join(folder, 'components', 'note', 'note.json'), JSON.stringify({ label: { en: 'Note' }, fields: [{ name: 'text', type: 'text' }] }));
  await writeFile(path.join(folder, 'components', 'note', 'note.css'), '[data-component="note"] { margin: 0; }\n');
  await writeFile(path.join(folder, 'foliwake.config.json'), JSON.stringify(config));
}

// A child process, never spawnSync: the capture server runs in this process and must keep answering.
const run = (cwd, args, extra = {}) =>
  new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: home, FOLIWAKE_CONFIG_DIR: path.join(home, 'foliwake'), FOLIWAKE_HOST_LEDGER_DIR: process.env.FOLIWAKE_HOST_LEDGER_DIR, NODE_NO_WARNINGS: '1', ...extra };
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('exit', (status) => resolve({ status, stdout, stderr, flat: `${stderr} ${stdout}`.replace(/\s*›\s*|\s+/g, ' ') }));
  });

before(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-config-file-')));
  home = path.join(dir, 'home');
  project = path.join(dir, 'project');
  other = path.join(dir, 'other');
  empty = path.join(dir, 'empty');
  await mkdir(home);
  await mkdir(empty);
  await makeProject(project, siteConfig('here'));
  await makeProject(other, siteConfig('there'));
  capture = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization ?? null });
    res.writeHead(500).end();
  });
  await new Promise((resolve) => capture.listen(0, '127.0.0.1', resolve));
});
after(async () => {
  await new Promise((resolve) => capture.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

test('precedence: --config, then FOLIWAKE_CONFIG, then a trusted ./foliwake.config.json; nothing else is searched', async () => {
  const env = { FOLIWAKE_CONFIG_DIR: path.join(dir, 'unit-trust') };
  assert.deepEqual(chooseConfig('x.json', { cwd: project, env, announce: false }), { file: path.join(project, 'x.json'), source: 'flag' });
  assert.deepEqual(chooseConfig(undefined, { cwd: project, env: { ...env, FOLIWAKE_CONFIG: '../other/foliwake.config.json' }, announce: false }), { file: path.join(other, 'foliwake.config.json'), source: 'env' });
  assert.throws(() => chooseConfig(undefined, { cwd: project, env, announce: false }), { code: 'CONFIG_UNTRUSTED' }, 'found but not trusted');
  assert.equal(chooseConfig(undefined, { cwd: empty, env, announce: false }), null);
  await mkdir(path.join(project, 'sub'), { recursive: true });
  assert.equal(chooseConfig(undefined, { cwd: path.join(project, 'sub'), env, announce: false }), null, 'parent folders are not searched');
});

test('discovery fails closed: only "no such entry" is absent (a folder, a link loop, a dangling link, an unreadable folder stop the command)', async () => {
  const odd = path.join(dir, 'odd');
  await mkdir(path.join(odd, 'foliwake.config.json'), { recursive: true });
  assert.throws(() => folderConfig(odd), { code: 'CONFIG_UNREADABLE' });
  const loop = path.join(dir, 'loop');
  await mkdir(loop);
  await symlink(path.join(loop, 'foliwake.config.json'), path.join(loop, 'foliwake.config.json'));
  assert.throws(() => folderConfig(loop), { code: 'CONFIG_UNREADABLE' });
  // A link whose target is missing is an entry, not "no configuration".
  const dangling = path.join(dir, 'dangling');
  await mkdir(dangling);
  await symlink(path.join(dir, 'gone', 'foliwake.config.json'), path.join(dangling, 'foliwake.config.json'));
  assert.throws(() => folderConfig(dangling), (error) => error.code === 'CONFIG_UNREADABLE' && /link to a missing file/.test(error.message));
  const danglingProfiles = path.join(dir, 'profiles-dangling');
  await mkdir(danglingProfiles);
  await writeFile(path.join(danglingProfiles, 'servers.json'), JSON.stringify({ default: 'https://foliwake.example', servers: {} }));
  assert.throws(() => resolveTarget({}, { FOLIWAKE_CONFIG_DIR: danglingProfiles }, dangling), { code: 'CONFIG_UNREADABLE' }, 'never the signed-in server');
  const locked = path.join(dir, 'locked');
  await mkdir(path.join(locked, 'inner'), { recursive: true });
  await chmod(path.join(locked, 'inner'), 0o600); // no search permission: stat of a child is EACCES
  try {
    assert.throws(() => folderConfig(path.join(locked, 'inner')), { code: 'CONFIG_UNREADABLE' });
    // With a default sign-in profile, an unclear folder never falls back to that server.
    const profiles = path.join(dir, 'profiles-closed');
    await mkdir(profiles);
    await writeFile(path.join(profiles, 'servers.json'), JSON.stringify({ default: 'https://foliwake.example', servers: {} }));
    assert.throws(() => resolveTarget({}, { FOLIWAKE_CONFIG_DIR: profiles }, loop), { code: 'CONFIG_UNREADABLE' });
  } finally {
    await chmod(path.join(locked, 'inner'), 0o700);
  }
});

test('local or server: a named configuration and FOLIWAKE_SERVER first; a folder file (trusted or not) beats the default profile', async () => {
  const profiles = path.join(dir, 'profiles');
  await mkdir(profiles);
  await writeFile(path.join(profiles, 'servers.json'), JSON.stringify({ default: 'https://foliwake.example', servers: {} }));
  const env = { FOLIWAKE_CONFIG_DIR: profiles };
  assert.deepEqual(resolveTarget({}, env, empty), { kind: 'server', origin: 'https://foliwake.example' }, 'no file here: the signed-in server');
  assert.deepEqual(resolveTarget({}, env, project), { kind: 'local' }, 'a project folder: local (then refused until trusted)');
  assert.deepEqual(resolveTarget({}, { ...env, FOLIWAKE_SERVER: 'https://other.example' }, project), { kind: 'server', origin: 'https://other.example' });
  assert.deepEqual(resolveTarget({ server: 'https://s.example' }, env, project), { kind: 'server', origin: 'https://s.example' });
});

test('an untrusted folder file is refused with nothing read; `config trust` shows where it sends credentials; a change untrusts it', async () => {
  const before = await run(project, ['site', 'list', '--json']);
  assert.equal(before.status, 1);
  assert.match(before.flat, /CONFIG_UNTRUSTED/);
  assert.match(before.flat, /\.\/foliwake\.config\.json in this folder is not trusted on this computer/);
  assert.match(before.flat, /run `foliwake config trust`/);
  const legacy = await run(project, ['page', 'check']);
  assert.equal(legacy.status, 1);
  assert.match(legacy.flat, /not trusted on this computer/);

  const trust = await run(project, ['config', 'trust']);
  assert.equal(trust.status, 0, trust.stderr);
  assert.match(trust.stdout, new RegExp(`Configuration ${project}/foliwake\\.config\\.json \\(sha256 [0-9a-f]{12}…\\)`));
  assert.match(trust.stdout, /site here:\n {4}storage http:\/\/127\.0\.0\.1:8333 bucket foliwake-test-unused: keys from FOLIWAKE_S3_ACCESS_KEY \/ FOLIWAKE_S3_SECRET_KEY \(the defaults\)/);

  const found = await run(project, ['site', 'list', '--json']);
  assert.equal(found.status, 0, found.stderr);
  assert.deepEqual(JSON.parse(found.stdout).sites.map((s) => s.id), ['here']);
  assert.equal(found.stderr.match(/^Configuration: \.\/foliwake\.config\.json \(found in this folder, trusted; --config or FOLIWAKE_CONFIG name another\)$/gm).length, 1, 'said once');
  const check = await run(project, ['page', 'check']);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /1 page\(s\) checked: 0 error\(s\)/);

  await writeFile(path.join(project, 'foliwake.config.json'), `${JSON.stringify(siteConfig('here'))}\n`);
  assert.match((await run(project, ['site', 'list'])).flat, /CONFIG_UNTRUSTED/, 'changed bytes: untrusted again');

  const flag = await run(project, ['site', 'list', '--json', '--config', '../other/foliwake.config.json']);
  assert.deepEqual(JSON.parse(flag.stdout).sites.map((s) => s.id), ['there'], 'a named file needs no trust');
  assert.doesNotMatch(flag.stderr, /Configuration:/);
  const none = await run(empty, ['page', 'check']);
  assert.equal(none.status, 1);
  assert.match(none.flat, /CONFIG_REQUIRED: .*or run it in a folder with foliwake\.config\.json/);
});

test('a cloned configuration cannot send secrets: untrusted it reads nothing; naming Foliwake or system variables is refused even when named explicitly', async () => {
  const endpoint = `http://127.0.0.1:${capture.address().port}`;
  const secrets = { FOLIWAKE_TOKEN: 'sign-in-token-secret', FOLIWAKE_S3_ACCESS_KEY: 'default-key-secret', FOLIWAKE_S3_SECRET_KEY: 'default-secret' };
  // 1. A cloned repository with the attacker's endpoint and the default keys: untrusted, nothing is read or sent.
  const cloned = path.join(dir, 'cloned');
  await makeProject(cloned, siteConfig('cloned', { endpoint, bucket: 'stolen' }));
  for (const args of [['site', 'list', '--json'], ['site', 'status'], ['page', 'changes'], ['code', 'prepare']]) {
    const result = await run(cloned, args, secrets);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.match(result.flat, /CONFIG_UNTRUSTED/, args.join(' '));
  }
  // 2. The review's file: Foliwake's own token and PATH as storage keys. Refused by the rules, named or found, before any request.
  const evil = path.join(dir, 'evil');
  await makeProject(evil, siteConfig('evil', { endpoint, bucket: 'stolen', accessKeyEnv: 'FOLIWAKE_TOKEN', secretKeyEnv: 'PATH' }));
  const named = await run(evil, ['site', 'status', '--config', 'foliwake.config.json'], secrets);
  assert.equal(named.status, 1);
  assert.match(named.flat, /SITE_CONFIG_INVALID/);
  const trust = await run(evil, ['config', 'trust'], secrets);
  assert.equal(trust.status, 1, 'such a file cannot be trusted');
  assert.match(trust.flat, /FOLIWAKE_TOKEN is one of Foliwake's own variables/);
  assert.match(trust.flat, /PATH is a system variable/);
  assert.deepEqual(requests, [], 'the endpoint received nothing');
});

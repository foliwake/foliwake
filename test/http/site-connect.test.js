// `foliwake create … --create-site / --link-site`, `foliwake site create` and `site link` end to end on 127.0.0.1:
// an API listener over a server configuration with a `provisioning` template and
// the real local store; the real CLI signs in (approved as a browser would), then
// creates a project and its site on the server. No GitHub is involved.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { openServerAuth } from '../../dist/auth/server-auth.js';
import { startApiServer } from '../../dist/http/server.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { AUTH_ENV, OWNER, decideInBrowser } from './helpers.js';
import { CLI_BIN, cliModule } from '../helpers/cli-package.js';

// The open CLI (@foliwake/cli, as installed) against this engine's server: the server's contract test.
const CLI = CLI_BIN;
const ENGINE_CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const store = localStoreConfig();
const prefix = `foliwake-test-cn${randomBytes(3).toString('hex')}`;

describe('site create and site link against a server', { timeout: 600_000, skip: SKIP_STORE }, () => {
  let dir;
  let serverConfig;
  let api;
  let base;
  let auth;
  let clientEnv;
  let author;

  const run = (args, { cwd = author, env = clientEnv, onStderr, bin = CLI } = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [bin, ...args], { cwd, env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        onStderr?.(stderr);
      });
      child.on('exit', (code) => resolve({ code, stdout, stderr }));
    });

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-site-connect-'));
    const serverDir = path.join(dir, 'server');
    await mkdir(serverDir);
    serverConfig = path.join(serverDir, 'foliwake.config.json');
    const provisioning = { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: store.endpoint, region: store.region, bucket: `${prefix}-{site}`, accessKeyEnv: 'CN_TEST_ACCESS_KEY', secretKeyEnv: 'CN_TEST_SECRET_KEY', createBucket: true } };
    await writeFile(serverConfig, `${JSON.stringify({ version: 1, addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' }, sites: [], provisioning }, null, 2)}\n`);
    process.env.CN_TEST_ACCESS_KEY = store.accessKeyId;
    process.env.CN_TEST_SECRET_KEY = store.secretAccessKey;
    api = await startApiServer({
      runtime: createCliRuntime({ configFile: serverConfig, contentFolder: null, debug: false }),
      port: 0,
      deviceFlow: { intervalS: 1 },
      openAuth: async (publicOrigin) => {
        auth = await openServerAuth({ configFile: serverConfig, publicOrigin, env: AUTH_ENV });
        auth.accounts.bootstrap(OWNER, { installationAdmin: false });
        return auth;
      },
    });
    base = api.publicOrigin;
    author = path.join(dir, 'author');
    await mkdir(author);
    clientEnv = {
      ...process.env,
      FOLIWAKE_CONFIG_DIR: path.join(dir, 'author-config'),
      GIT_AUTHOR_NAME: 'Author',
      GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Author',
      GIT_COMMITTER_EMAIL: 'author@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
    };
    delete clientEnv.FOLIWAKE_CONFIG;
    delete clientEnv.FOLIWAKE_SERVER;
    delete clientEnv.FOLIWAKE_TOKEN;
    await signIn(clientEnv, OWNER);
  });

  async function signIn(env, email) {
    let approving = null;
    const login = await run(['login', base, '--insecure-storage', '--no-browser', '--json'], {
      env,
      onStderr: (stderr) => {
        const code = /one-time code: (\S+)/.exec(stderr)?.[1];
        if (code && !approving) approving = decideInBrowser({ base, auth }, code, { email });
      },
    });
    await approving;
    assert.equal(login.code, 0, login.stderr);
  }
  after(async () => {
    await api?.close();
    for (const site of ['mytest', 'second']) await deleteTestBucket({ ...store, bucket: `${prefix}-${site}` }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  test('create --create-site: the project, its site on the server with release 1 from its first commit, and the next steps', async () => {
    const created = await run(['create', 'mytest', '--no-interactive', '--create-site']);
    assert.equal(created.code, 0, created.stdout + created.stderr);
    assert.doesNotMatch(created.stderr, /ExperimentalWarning/);
    assert.match(created.stdout, new RegExp(`^Created site mytest in organisation default on ${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.$`, 'm'));
    assert.match(created.stdout, /^Release 1: sr_[0-9a-f]+ with code cd_[0-9a-f]+ \(commit [0-9a-f]{7}\); nothing is published yet\.$/m);
    assert.match(created.stdout, /^Preview: http:\/\/mytest\.preview\.test$/m);
    assert.match(created.stdout, /^Live: {4}http:\/\/mytest--default\.live\.test$/m);
    assert.match(created.stdout, /Next steps \(nothing of this was done for you\):/);
    assert.match(created.stdout, /FOLIWAKE_SITE_ID=mytest/);
    // Nothing of the server's own: no bucket, no server path, no token.
    const token = JSON.parse(await readFile(path.join(clientEnv.FOLIWAKE_CONFIG_DIR, 'credentials.json'), 'utf8'))[base];
    for (const secret of [prefix, path.join(dir, 'server'), token, store.secretAccessKey]) assert.ok(!(created.stdout + created.stderr).includes(secret), `the output holds ${secret === token ? 'the token' : secret}`);

    const connection = JSON.parse(await readFile(path.join(author, 'mytest', '.foliwake', 'connection.json'), 'utf8'));
    assert.deepEqual(connection, { server: base, site: 'mytest', org: 'default' });
    const raw = JSON.parse(await readFile(serverConfig, 'utf8'));
    assert.deepEqual(raw.sites.map((site) => [site.id, site.org]), [['mytest', 'default']]);
    assert.equal((await createS3Store({ ...store, bucket: `${prefix}-mytest` }).get('refs/live.json')).status, 'ok');
    const checkoutIndex = await readFile(path.join(dir, 'server', 'sites', 'mytest', 'frontend', 'content', 'index.md'), 'utf8');
    assert.equal(checkoutIndex, await readFile(path.join(author, 'mytest', 'content', 'index.md'), 'utf8'), 'the server holds the project pages');

    const status = await run(['site', 'status', '--server', base, '--site', 'mytest', '--json']);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).live.generation, 1);
  });

  test('site create again in the same folder: SITE_EXISTS, nothing changes', async () => {
    const before = await readFile(serverConfig, 'utf8');
    const again = await run(['site', 'create', 'mytest'], { cwd: path.join(author, 'mytest') });
    assert.equal(again.code, 1);
    assert.match(again.stderr, /SITE_EXISTS/);
    assert.equal(await readFile(serverConfig, 'utf8'), before);
  });

  test('site create --no-code --json: the site without release 1', async () => {
    const created = await run(['create', 'second-project', '--no-interactive', '--no-connect']);
    assert.equal(created.code, 0, created.stderr);
    const connected = await run(['site', 'create', 'second', '--no-code', '--json'], { cwd: path.join(author, 'second-project') });
    assert.equal(connected.code, 0, connected.stderr);
    const answer = JSON.parse(connected.stdout);
    assert.equal(answer.server, base);
    assert.equal(answer.operation.state, 'succeeded');
    assert.deepEqual(answer.result.releaseOne, { state: 'waiting' });
  });

  test('not signed in: refused with the hint, nothing sent', async () => {
    const elsewhere = { ...clientEnv, FOLIWAKE_CONFIG_DIR: path.join(dir, 'nobody') };
    const refused = await run(['site', 'create', 'third'], { cwd: path.join(author, 'mytest'), env: elsewhere });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /Not signed in to a Foliwake server\. Sign in first: `foliwake login \[<server>\]`/);
    const named = await run(['site', 'link', 'mytest', '--server', base], { cwd: path.join(author, 'mytest'), env: elsewhere });
    assert.equal(named.code, 1);
    assert.match(named.stderr, new RegExp(`Not signed in to ${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.ok(!JSON.parse(await readFile(serverConfig, 'utf8')).sites.some((site) => site.id === 'third'));
  });

  test('site link: an admin or a developer links a folder to an existing site; an author may not; nothing changes on the server', async () => {
    const before = await readFile(serverConfig, 'utf8');
    const clone = path.join(author, 'clone');
    await mkdir(clone);
    const linked = await run(['site', 'link', 'mytest', '--json'], { cwd: clone });
    assert.equal(linked.code, 0, linked.stderr);
    assert.deepEqual(JSON.parse(linked.stdout).site.id, 'mytest');
    assert.deepEqual(JSON.parse(await readFile(path.join(clone, '.foliwake', 'connection.json'), 'utf8')), { server: base, site: 'mytest', org: 'default' });
    // --relink: the folder is linked to mytest already (checked before the server is asked).
    const unknown = await run(['site', 'link', 'nosuch', '--relink'], { cwd: clone });
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /There is no site "nosuch"/);

    for (const [email, role] of [['dev@example.com', 'developer'], ['writer@example.com', 'author']]) auth.accounts.invite({ org: 'default', email, role, invitedBy: null });
    const devEnv = { ...clientEnv, FOLIWAKE_CONFIG_DIR: path.join(dir, 'dev-config') };
    const authorEnv = { ...clientEnv, FOLIWAKE_CONFIG_DIR: path.join(dir, 'author-only-config') };
    await signIn(devEnv, 'dev@example.com');
    await signIn(authorEnv, 'writer@example.com');
    const devFolder = path.join(author, 'dev-clone');
    await mkdir(devFolder);
    const dev = await run(['site', 'link', 'mytest'], { cwd: devFolder, env: devEnv });
    assert.equal(dev.code, 0, dev.stderr);
    assert.match(dev.stdout, /^Linked this folder to site mytest \(organisation default\)/m);
    // --relink: the folder is linked to mytest; a developer may create sites in no organisation (org.list), so the
    // CLI refuses before asking the server to create one.
    const devCreate = await run(['site', 'create', 'devsite', '--no-code', '--relink'], { cwd: devFolder, env: devEnv });
    assert.equal(devCreate.code, 1);
    assert.match(devCreate.stderr, /This account may not create sites: that needs the admin role in an organisation\./);
    const writer = await run(['site', 'link', 'mytest'], { cwd: devFolder, env: authorEnv });
    assert.equal(writer.code, 1);
    assert.match(writer.stderr, /needs the developer or admin role in organisation default/);
    assert.equal(await readFile(serverConfig, 'utf8'), before);
  });

  test('create --link-site: a new project linked to an existing site', async () => {
    const created = await run(['create', 'linked-project', '--no-interactive', '--link-site', 'mytest']);
    assert.equal(created.code, 0, created.stdout + created.stderr);
    assert.match(created.stdout, /^Linked this folder to site mytest/m);
    assert.equal(JSON.parse(await readFile(path.join(author, 'linked-project', '.foliwake', 'connection.json'), 'utf8')).site, 'mytest');
  });

  test('foliwake preview in the linked folder: the pages (uncommitted too) and the committed code go to the server, the preview is built there', async () => {
    const project = path.join(author, 'mytest');
    const index = path.join(project, 'content', 'index.md');
    await writeFile(index, (await readFile(index, 'utf8')).replace('# Your Foliwake site is running', '# Your Foliwake site is running from the demo'));
    const previewed = await run(['preview'], { cwd: project });
    assert.equal(previewed.code, 0, previewed.stdout + previewed.stderr);
    assert.doesNotMatch(previewed.stderr, /ExperimentalWarning/);
    const release = /^Preview (sr_[0-9a-f]+) is ready: http:\/\/mytest\.preview\.test\.$/m.exec(previewed.stdout)?.[1];
    assert.ok(release, previewed.stdout);
    const last = JSON.parse(await readFile(path.join(project, '.foliwake', 'last-preview.json'), 'utf8'));
    assert.equal(last.siteRelease, release);
    const status = JSON.parse((await run(['site', 'status', '--server', base, '--site', 'mytest', '--json'])).stdout);
    assert.equal(status.preview.site_release, release);
    assert.equal(status.live.generation, 1, 'live is unchanged');

    // Again, after the preview moved on: it reads the preview it now expects and goes through.
    const again = await run(['preview', '--json'], { cwd: project });
    assert.equal(again.code, 0, again.stderr);
    assert.notEqual(JSON.parse(again.stdout).siteRelease, release);

    // Uncommitted code is refused before anything is sent.
    await writeFile(path.join(project, 'styles', 'styles.css'), `${await readFile(path.join(project, 'styles', 'styles.css'), 'utf8')}\nbody { color: red; }\n`);
    const dirty = await run(['preview'], { cwd: project });
    assert.equal(dirty.code, 1);
    assert.match(dirty.stderr, /The code has uncommitted changes/);
  });

  test('the engine: foliwake preview in a folder that is not linked keeps the local preview', async () => {
    assert.equal((await run(['create', 'plain-project', '--no-interactive', '--no-connect'])).code, 0);
    const engine = { cwd: path.join(author, 'plain-project'), bin: ENGINE_CLI };
    const plain = await run(['preview', '--help'], engine);
    assert.doesNotMatch(plain.stdout + plain.stderr, /project preview|linked to a site/, 'the old local preview answers');
    const linked = await run(['preview', '--help'], { cwd: path.join(author, 'mytest'), bin: ENGINE_CLI });
    assert.match(linked.stdout + linked.stderr, /project preview/);
  });

  test('foliwake publish in the linked folder: the pages the last preview changed, expect filled in, asked or --yes; stale previews refused', async () => {
    const project = path.join(author, 'mytest');
    // The last test left uncommitted code; put it back and preview what is there.
    await run(['--version'], { cwd: project });
    await new Promise((resolve, reject) => spawn('git', ['checkout', '--', 'styles'], { cwd: project, env: clientEnv }).on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`git ${code}`)))));
    const previewed = await run(['preview', '--json'], { cwd: project });
    assert.equal(previewed.code, 0, previewed.stderr);
    const release = JSON.parse(previewed.stdout).siteRelease;

    const unasked = await run(['publish'], { cwd: project });
    assert.equal(unasked.code, 2);
    assert.match(unasked.stderr, /pass --yes/);
    const published = await run(['publish', '--yes'], { cwd: project });
    assert.equal(published.code, 0, published.stdout + published.stderr);
    assert.match(published.stdout, new RegExp(`^From preview ${release}:`, 'm'));
    assert.match(published.stdout, /^ {2}new +home/m);
    assert.match(published.stdout, /^Published 1 page: live is release 2 \(sr_[0-9a-f]+\)\.$/m);
    const nothing = await run(['publish', '--yes'], { cwd: project });
    assert.equal(nothing.code, 0);
    assert.match(nothing.stdout, /^Nothing to publish/m);

    // A newer preview than the one this folder remembers: refused with the hint.
    const index = path.join(project, 'content', 'index.md');
    await writeFile(index, (await readFile(index, 'utf8')).replace('from the demo', 'from the demo, edited'));
    assert.equal((await run(['preview'], { cwd: project })).code, 0);
    const lastFile = path.join(project, '.foliwake', 'last-preview.json');
    const last = JSON.parse(await readFile(lastFile, 'utf8'));
    await writeFile(lastFile, JSON.stringify({ ...last, siteRelease: release }));
    const stale = await run(['publish', 'content/index.md', '--yes'], { cwd: project });
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /The preview changed since it was reviewed\. Run `foliwake preview`, review it/);
    await writeFile(lastFile, JSON.stringify(last));
    const byPath = await run(['publish', 'content/index.md', '--yes'], { cwd: project });
    assert.equal(byPath.code, 0, byPath.stderr);
    assert.match(byPath.stdout, /^ {2}changed +home/m);
    assert.equal((await run(['publish', 'README.md', '--yes'], { cwd: project })).code, 1, 'a path outside content/ is refused');

    // Pages are real files inside content/: a link (to a file, to a folder, to a parent) is refused by name.
    const outside = path.join(dir, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'secret.md'), '---\nid: secret\n---\n\nx\n');
    await symlink(path.join(outside, 'secret.md'), path.join(project, 'content', 'link.md'));
    await symlink(outside, path.join(project, 'content', 'linked'));
    await symlink('..', path.join(project, 'content', 'loop'));
    for (const [given, expected] of [['content/link.md', /link\.md is a symbolic link/], ['content/linked/secret.md', /is not inside content\//], ['content/', /is a symbolic link/]]) {
      const refused = await run(['publish', given, '--yes'], { cwd: project });
      assert.equal(refused.code, 1, given);
      assert.match(refused.stderr, expected, given);
    }
    for (const name of ['link.md', 'linked', 'loop']) await rm(path.join(project, 'content', name));
    // The id as the server's reader reads it, a comment after it included.
    await writeFile(index, (await readFile(index, 'utf8')).replace(/^id: home$/m, 'id: home # stable identifier').replace('edited', 'edited again'));
    assert.equal((await run(['preview'], { cwd: project })).code, 0);
    const commented = await run(['publish', 'content/index.md', '--yes'], { cwd: project });
    assert.equal(commented.code, 0, commented.stderr);
    assert.match(commented.stdout, /^ {2}changed +home/m);

    const off = await run(['project', 'unpublish', 'content/index.md', '--yes'], { cwd: project });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stdout, /^Took 1 page off live/m);
  });
});

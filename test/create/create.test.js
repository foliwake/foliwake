// `foliwake create` (src/create/): answers from flags, prompts and defaults; the
// rules for a non-empty folder; `.git` never touched; the first commit with the
// user's own Git identity; the starters checked before anything is written. No store needed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { projectFiles } from '../../dist/create/files.js';
import { projectProblems } from '../../dist/create/validate.js';
import { CLI, CreateUsageError, EXIT_CANCELLED, IDENTITY, KEY, REPO, git, plainIO, runCreate, terminalIO, workspace } from './helpers.js';

const cleanups = [];
after(() => Promise.all(cleanups.map((fn) => fn())));
async function ws(options) {
  const w = await workspace(options);
  cleanups.push(w.remove);
  return w;
}
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const tree = async (dir) => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).filter((f) => !f.startsWith('.git/')).sort();

test('without a terminal nothing is asked: defaults folder foliwake-site, minimal, no site id, Git with a first commit', async () => {
  const w = await ws();
  const run = plainIO(w.cwd, w.env);
  assert.equal(await runCreate({}, run.io), 0, run.err());
  const target = path.join(w.cwd, 'foliwake-site');
  assert.deepEqual(await tree(target), [
    '.foliwake/schemas/block-1.schema.json', // for editors (`$schema`), git-ignored: not committed
    '.foliwake/types/blocks/note.d.ts',
    '.foliwake/types/foliwake.d.ts', // for editors (jsconfig.json maps `foliwake` there), git-ignored
    '.github/actions/foliwake-request/action.yml',
    '.github/scripts/foliwake-report.py',
    '.github/workflows/branch-preview.yml',
    '.github/workflows/frontend-checks.yml',
    '.github/workflows/production.yml',
    '.gitignore',
    'README.md',
    'components/note/note.css',
    'components/note/note.example.md',
    'components/note/note.json',
    'content/images/foliwake-logo.png',
    'content/index.md',
    'foliwake.config.json',
    'jsconfig.json',
    'package.json',
    'scripts/components.js',
    'site.yaml',
    'styles/styles.css',
    'tests/site.test.mjs',
    'tests/workflows.test.mjs',
  ]);
  const config = json(path.join(target, 'foliwake.config.json'));
  assert.equal(config.sites[0].id, 'foliwake-site', 'local id from the folder name');
  assert.deepEqual(config.sites[0].sources, [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }]);
  assert.equal(json(path.join(target, 'package.json')).name, 'foliwake-site');
  // The first commit: branch main, the configured identity, every file, a clean tree.
  assert.equal(git(target, w.env, 'symbolic-ref', '--short', 'HEAD'), 'main', 'main, not the configured default branch');
  assert.equal(git(target, w.env, 'log', '-1', '--format=%an <%ae>|%cn <%ce>'), `${IDENTITY.name} <${IDENTITY.email}>|${IDENTITY.name} <${IDENTITY.email}>`);
  assert.equal(git(target, w.env, 'status', '--porcelain'), '');
  assert.equal(git(target, w.env, 'ls-files').split('\n').length, 20);
  assert.match(run.out(), /Created foliwake-site \(template minimal, Foliwake [^)]+\)\.\nGit: new repository \(branch main\), first commit [0-9a-f]{7}\./);
  assert.match(run.out(), /Next:\n {2}cd foliwake-site\n {2}foliwake dev --watch\n/);
  assert.doesNotMatch(run.out(), /[◆◇│]/, 'no prompt was drawn');
});

test('flags: template, site id, --no-git, a nested folder name', async () => {
  const w = await ws();
  const run = plainIO(w.cwd, w.env);
  assert.equal(await runCreate({ folder: 'sites/My Site', template: 'examples', site: 'shop', git: false }, run.io), 0, run.err());
  const target = path.join(w.cwd, 'sites', 'My Site');
  assert.ok(!existsSync(path.join(target, '.git')), 'no repository with --no-git');
  const files = await tree(target);
  for (const file of ['components/quiz/quiz.js', 'components/steps/steps.json', 'content/blocks.md', 'components/note/note.json']) assert.ok(files.includes(file), file);
  const config = json(path.join(target, 'foliwake.config.json'));
  assert.equal(config.sites[0].id, 'shop');
  assert.equal(config.sites[0].liveHosts[0], 'shop.localhost');
  assert.equal(json(path.join(target, 'package.json')).name, 'my-site');
  const readme = await readFile(path.join(target, 'README.md'), 'utf8');
  assert.match(readme, /^# My Site\n/);
  assert.match(readme, /template `examples`/);
  assert.match(readme, /site id `shop`/);
  assert.doesNotMatch(readme, /\{\{\w+\}\}/, 'every placeholder filled');
  assert.match(run.out(), /Git: skipped\./);
  assert.match(run.out(), /cd 'sites\/My Site'/, 'a quoted shell word');
});

test('refused input: unknown template, bad site id, empty folder name', async () => {
  const w = await ws();
  for (const request of [{ template: 'big' }, { site: 'Bad_ID' }, { folder: '  ' }]) {
    await assert.rejects(runCreate(request, plainIO(w.cwd, w.env).io), CreateUsageError, JSON.stringify(request));
  }
  assert.deepEqual(await readdir(w.cwd), [], 'nothing written');
});

test('a non-empty folder without a choice is refused and left as it was; a folder with only .git counts as empty', async () => {
  const w = await ws();
  const target = path.join(w.cwd, 'site');
  await mkdir(path.join(target, '.git'), { recursive: true });
  await writeFile(path.join(target, '.git', 'marker'), 'mine');
  await writeFile(path.join(target, 'notes.txt'), 'mine');
  await assert.rejects(runCreate({ folder: 'site' }, plainIO(w.cwd, w.env).io), /site is not empty \(notes\.txt\)\. .*--overwrite.*--keep-existing/);
  assert.deepEqual((await readdir(target)).sort(), ['.git', 'notes.txt']);

  const onlyGit = path.join(w.cwd, 'only-git');
  await mkdir(path.join(onlyGit, '.git'), { recursive: true });
  await writeFile(path.join(onlyGit, '.git', 'marker'), 'mine');
  const run = plainIO(w.cwd, w.env);
  assert.equal(await runCreate({ folder: 'only-git', git: false }, run.io), 0, run.err());
  assert.equal(await readFile(path.join(onlyGit, '.git', 'marker'), 'utf8'), 'mine');
});

test('--overwrite removes the existing files but never .git, and inside a repository nothing is committed', async () => {
  const w = await ws();
  const target = path.join(w.cwd, 'site');
  await mkdir(target);
  git(target, w.env, 'init', '-q');
  const head = readFileSync(path.join(target, '.git', 'HEAD'), 'utf8');
  await mkdir(path.join(target, 'old', 'deep'), { recursive: true });
  await writeFile(path.join(target, 'old', 'deep', 'a.txt'), 'old');
  await writeFile(path.join(target, 'README.md'), 'old readme');
  const run = plainIO(w.cwd, w.env);
  assert.equal(await runCreate({ folder: 'site', existing: 'clear' }, run.io), 0, run.err());
  assert.ok(!existsSync(path.join(target, 'old')), 'old files removed');
  assert.notEqual(await readFile(path.join(target, 'README.md'), 'utf8'), 'old readme');
  assert.equal(readFileSync(path.join(target, '.git', 'HEAD'), 'utf8'), head, '.git untouched');
  assert.throws(() => git(target, w.env, 'rev-parse', 'HEAD'), 'no commit was made in the existing repository');
  assert.match(run.out(), /Git: site is inside the repository .*; no repository was created and nothing was committed\./);
});

test('--keep-existing adds next to existing files, refuses to replace one, and never commits them', async () => {
  const w = await ws();
  const target = path.join(w.cwd, 'site');
  await mkdir(target);
  await writeFile(path.join(target, 'notes.txt'), 'mine');
  const run = plainIO(w.cwd, w.env);
  assert.equal(await runCreate({ folder: 'site', existing: 'keep' }, run.io), 0, run.err());
  assert.equal(await readFile(path.join(target, 'notes.txt'), 'utf8'), 'mine');
  assert.deepEqual(git(target, w.env, 'status', '--porcelain'), '?? notes.txt', 'the kept file is not committed');

  const clash = path.join(w.cwd, 'clash');
  await mkdir(path.join(clash, 'content'), { recursive: true });
  await writeFile(path.join(clash, 'content', 'index.md'), 'mine');
  await assert.rejects(runCreate({ folder: 'clash', existing: 'keep' }, plainIO(w.cwd, w.env).io), /clash already has content\/index\.md; kept files are never replaced\. Nothing was written\./);
  assert.deepEqual(await tree(clash), ['content/index.md']);
});

test('the first commit uses the configured identity only; without one the project stays and the run says how to finish (exit 1)', async () => {
  const w = await ws({ identity: null });
  const run = plainIO(w.cwd, { ...w.env, EMAIL: '', GIT_AUTHOR_NAME: undefined });
  assert.equal(await runCreate({ folder: 'site' }, run.io), 1);
  const target = path.join(w.cwd, 'site');
  assert.ok(existsSync(path.join(target, 'content', 'index.md')), 'the project files stay');
  assert.ok(existsSync(path.join(target, '.git')), 'the repository exists');
  assert.match(run.out(), /Git: FAILED at `git commit`/);
  assert.match(run.err(), /git config --global user\.name/);
});

test('a terminal asks only what is missing, in order; Enter takes the defaults', async () => {
  const w = await ws();
  const term = terminalIO(w.cwd, w.env, [
    [/Project folder/, KEY.enter],
    [/Template/, KEY.down + KEY.enter],
    [/Site id/, `blog${KEY.enter}`],
    [/React support/, KEY.enter],
    [/Storybook/, KEY.enter],
    [/Git repository/, KEY.enter],
  ]);
  assert.equal(await runCreate({}, term.io), 0, term.err() + term.screen());
  assert.equal(term.answered(), 6);
  assert.ok(!existsSync(path.join(w.cwd, 'foliwake-site', '.storybook')), 'Storybook: No by default');
  assert.ok(!existsSync(path.join(w.cwd, 'foliwake-site', 'scripts/vendor')), 'React: No by default');
  const target = path.join(w.cwd, 'foliwake-site');
  assert.ok(existsSync(path.join(target, 'components/quiz/quiz.js')), 'examples chosen with ↓');
  assert.equal(json(path.join(target, 'foliwake.config.json')).sites[0].id, 'blog');
  assert.ok(git(target, w.env, 'rev-parse', 'HEAD'));

  // Everything given: no question at all, even in a terminal.
  const all = terminalIO(w.cwd, w.env, []);
  assert.equal(await runCreate({ folder: 'given', template: 'minimal', site: '', react: false, storybook: false, git: false }, all.io), 0, all.err());
  assert.doesNotMatch(all.screen(), /Project folder|Template|Site id|React|Storybook|Git repository/);
});

test('a terminal asks about a non-empty folder; Ctrl+C in any question cancels with nothing written (exit 130)', async () => {
  const w = await ws();
  const target = path.join(w.cwd, 'site');
  await mkdir(target);
  await writeFile(path.join(target, 'notes.txt'), 'mine');
  const cancelled = terminalIO(w.cwd, w.env, [[/is not empty \(notes\.txt\)\. What now\?/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'site' }, cancelled.io), EXIT_CANCELLED);
  assert.match(cancelled.screen(), /Operation cancelled\. Nothing was created\./);
  assert.deepEqual(await readdir(target), ['notes.txt']);

  const ctrlC = terminalIO(w.cwd, w.env, [[/Template/, KEY.ctrlC]]);
  assert.equal(await runCreate({ folder: 'fresh' }, ctrlC.io), EXIT_CANCELLED);
  assert.match(ctrlC.screen(), /Operation cancelled/);
  assert.ok(!existsSync(path.join(w.cwd, 'fresh')));

  const clear = terminalIO(w.cwd, w.env, [[/What now\?/, KEY.down + KEY.enter]]);
  assert.equal(await runCreate({ folder: 'site', template: 'minimal', site: '', react: false, storybook: false, git: false }, clear.io), 0, clear.err());
  assert.ok(!existsSync(path.join(target, 'notes.txt')), 'removed after choosing "Remove"');
});

test('a broken starter is caught by the code-release and page checks', async () => {
  const w = await ws();
  const target = path.join(w.cwd, 'x');
  for (const template of ['minimal', 'examples']) assert.deepEqual(await projectProblems(await projectFiles({ template, target, siteId: null })), [], template);
  const files = await projectFiles({ template: 'examples', target, siteId: null });
  const replace = (file, text) => files.map((f) => (f.path === file ? { ...f, bytes: Buffer.from(text) } : f));
  const withoutLoader = files.filter((f) => f.path !== 'scripts/components.js');
  assert.ok((await projectProblems(withoutLoader)).some((p) => /code release: missing required file scripts\/components\.js/.test(p)));
  const badImport = replace('components/quiz/quiz.js', "import x from 'lodash';\nexport default function init() {}\n");
  assert.ok((await projectProblems(badImport)).some((p) => /code release: .*"lodash" is not relative/.test(p)));
  const badPage = replace('content/index.md', '---\nid: home\npath: /\ntitle: Home\n---\n\n# Home\n\n:::note\n\n### Only a title\n\n:::\n');
  assert.ok((await projectProblems(badPage)).some((p) => /^pages: content\/index\.md/.test(p)), 'a page that does not fit its block');
});

test('the starter loader is the engine loader (no drift)', () => {
  assert.equal(readFileSync(path.join(REPO, 'starters/shared/scripts/components.js'), 'utf8'), readFileSync(path.join(REPO, 'scripts/components.js'), 'utf8'));
});

test('through the CLI: -h, refused values exit 2, conflicting flags exit 2', async () => {
  const w = await ws();
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: w.cwd, env: w.env, encoding: 'utf8' });
  const help = cli('create', '-h');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--\[no-\]git/);
  assert.match(help.stdout, /--template=<option>/);
  assert.equal(cli('create', 'x', '--site', 'Bad_ID').status, 2);
  assert.equal(cli('create', 'x', '--overwrite', '--keep-existing').status, 2);
  assert.equal(cli('create', 'x', '--template', 'big').status, 2);
  const created = cli('create', 'cli-site', '--no-git');
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /Created cli-site \(template minimal/);
  const again = cli('create', 'cli-site', '--no-interactive');
  assert.equal(again.status, 2);
  assert.match(again.stderr, /cli-site is not empty/);
  assert.match(cli('--help').stdout, /COMMANDS\n(?:.*\n)*? {2}create {2,}/, 'listed among the top-level commands of the main help');
  await rm(path.join(w.cwd, 'cli-site'), { recursive: true });
});

const SIGNED = [
  { origin: 'http://localhost:8080', signedIn: true, account: 'owner@example.com', lastUsed: true },
  { origin: 'http://localhost:8098', signedIn: true, account: null, lastUsed: false },
  { origin: 'https://cloud.example', signedIn: false, account: null, lastUsed: false },
];

/** A connector that records what create asked of it; `signIn` answers as given. */
function fakeConnector(calls, { servers = SIGNED, choices = { mayCreate: true, sites: ['old'] }, signIn = true, preset = null } = {}) {
  return {
    servers: async () => servers,
    presetServer: () => preset,
    origin: (typed) => {
      if (!/^https?:\/\/[^/]+$/.test(typed)) throw new Error(`"${typed}" is not a server address`);
      return typed;
    },
    signIn: async (origin) => (calls.push(['signIn', origin]), signIn),
    choices: async (server) => (calls.push(['choices', server]), choices),
    create: async (request) => (calls.push(['create', request.site, request.server]), 0),
    link: async (request) => (calls.push(['link', request.site, request.server]), 0),
  };
}

test('«Connect to a Foliwake server?»: each signed-in server (account, last used), signed-out ones, another, not now; then create (admins only), link, or not now', async () => {
  const w = await ws();
  const calls = [];
  const given = { template: 'minimal', site: 'shop', react: false, storybook: false, git: true };

  const admin = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.enter], [/Site on http:\/\/localhost:8080/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'a', ...given }, { ...admin.io, connector: fakeConnector(calls) }), 0, admin.err());
  assert.match(admin.screen(), /http:\/\/localhost:8080 — owner@example\.com · last used\n[\s\S]*http:\/\/localhost:8098\n[\s\S]*https:\/\/cloud\.example — sign in\n[\s\S]*Another server…[\s\S]*Not now/);
  assert.match(admin.screen(), /Create a new site "shop"[\s\S]*Link an existing site[\s\S]*Not now/);
  assert.deepEqual(calls.splice(0), [['choices', 'http://localhost:8080'], ['create', 'shop', 'http://localhost:8080']], 'signed in already: no sign-in');

  const developer = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.down + KEY.enter], [/Site on/, KEY.enter], [/Which site\?/, KEY.down + KEY.enter]]);
  assert.equal(await runCreate({ folder: 'b', ...given }, { ...developer.io, connector: fakeConnector(calls, { choices: { mayCreate: false, sites: ['one', 'two'] } }) }), 0, developer.err());
  assert.doesNotMatch(developer.screen(), /Create a new site/, 'only an admin is offered a new site');
  assert.deepEqual(calls.splice(0), [['choices', 'http://localhost:8098'], ['link', 'two', 'http://localhost:8098']]);

  const later = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.enter], [/Site on/, KEY.down + KEY.down + KEY.enter]]);
  assert.equal(await runCreate({ folder: 'c', ...given }, { ...later.io, connector: fakeConnector(calls) }), 0, later.err());
  assert.deepEqual(calls.splice(0), [['choices', 'http://localhost:8080']], 'not now on the second question runs nothing');

  const notNow = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.down.repeat(4) + KEY.enter]]);
  assert.equal(await runCreate({ folder: 'd', ...given }, { ...notNow.io, connector: fakeConnector(calls) }), 0, notNow.err());
  assert.match(notNow.screen(), /To publish it: sign in with `foliwake login`/);
  assert.deepEqual(calls.splice(0), []);

  // Without a first commit the question is still asked (linking needs none).
  const uncommitted = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.enter], [/Site on/, KEY.down + KEY.enter], [/Which site\?/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'f', ...given, git: false }, { ...uncommitted.io, connector: fakeConnector(calls) }), 0, uncommitted.err());
  assert.deepEqual(calls.splice(0), [['choices', 'http://localhost:8080'], ['link', 'old', 'http://localhost:8080']]);

  for (const flags of [{ createSite: true }, { linkSite: 'old' }, { server: 'http://localhost:8080' }]) {
    await assert.rejects(runCreate({ folder: 'g', ...given, connect: false, ...flags }, { ...plainIO(w.cwd, w.env).io, connector: fakeConnector(calls) }), (error) => error instanceof CreateUsageError && /--no-connect conflicts/.test(error.message));
  }
});

test('create signs in inline to a signed-out or new server: success goes on; a cancelled or failed sign-in keeps the project and prints the hint', async () => {
  const w = await ws();
  const calls = [];
  const given = { template: 'minimal', site: 'shop', react: false, storybook: false, git: true };

  const signedOut = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.down + KEY.down + KEY.enter], [/Site on https:\/\/cloud\.example/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'a', ...given }, { ...signedOut.io, connector: fakeConnector(calls) }), 0, signedOut.err());
  assert.match(signedOut.screen(), /Signing in to https:\/\/cloud\.example \(as `foliwake login https:\/\/cloud\.example`\)/);
  assert.deepEqual(calls.splice(0), [['signIn', 'https://cloud.example'], ['choices', 'https://cloud.example'], ['create', 'shop', 'https://cloud.example']]);

  // A newcomer (only Foliwake Cloud, not signed in): "Another server…" is preselected and offers http://localhost:8080 (Enter takes it).
  const cloud = { origin: 'https://cloud.foliwake.org', signedIn: false, account: null, lastUsed: false, title: 'Foliwake Cloud (cloud)' };
  const fresh = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.enter], [/Server address/, KEY.enter], [/Site on http:\/\/localhost:8080/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'b', ...given }, { ...fresh.io, connector: fakeConnector(calls, { servers: [cloud] }) }), 0, fresh.err());
  assert.match(fresh.screen(), /Foliwake Cloud \(cloud\) — sign in\n[\s\S]*Another server… \(http:\/\/localhost:8080\)/);
  assert.deepEqual(calls.splice(0), [['signIn', 'http://localhost:8080'], ['choices', 'http://localhost:8080'], ['create', 'shop', 'http://localhost:8080']]);
  // Foliwake Cloud chosen: signed in inline like any other server.
  const toCloud = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.down.repeat(3) + KEY.enter], [/Site on https:\/\/cloud\.foliwake\.org/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'b2', ...given }, { ...toCloud.io, connector: fakeConnector(calls, { servers: [...SIGNED, cloud] }) }), 0, toCloud.err());
  assert.deepEqual(calls.splice(0), [['signIn', 'https://cloud.foliwake.org'], ['choices', 'https://cloud.foliwake.org'], ['create', 'shop', 'https://cloud.foliwake.org']]);

  // Another server, typed (a wrong address is refused by the question first).
  const typed = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.down.repeat(3) + KEY.enter], [/Server address/, 'nonsense\r'], [/not a server address/, '\x7f'.repeat(8) + 'https://new.example\r'], [/Site on https:\/\/new\.example/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'c', ...given }, { ...typed.io, connector: fakeConnector(calls) }), 0, typed.err());
  assert.deepEqual(calls.splice(0), [['signIn', 'https://new.example'], ['choices', 'https://new.example'], ['create', 'shop', 'https://new.example']]);

  // Ctrl+C or a failure in the sign-in: the project stays, the hint is printed, the exit status is create's own.
  const failed = terminalIO(w.cwd, w.env, [[/Connect to a Foliwake server\?/, KEY.down + KEY.down + KEY.enter]]);
  assert.equal(await runCreate({ folder: 'd', ...given }, { ...failed.io, connector: fakeConnector(calls, { signIn: false }) }), 0, failed.err());
  assert.ok(existsSync(path.join(w.cwd, 'd', 'foliwake.config.json')), 'the project is kept');
  assert.match(failed.screen(), /To publish it: sign in with `foliwake login`/);
  assert.deepEqual(calls.splice(0), [['signIn', 'https://cloud.example']]);

  // --server (or FOLIWAKE_SERVER): the server question is not asked; not signed in there: the sign-in.
  const flagged = terminalIO(w.cwd, w.env, [[/Site on https:\/\/flag\.example/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'e', ...given, server: 'https://flag.example' }, { ...flagged.io, connector: fakeConnector(calls) }), 0, flagged.err());
  assert.doesNotMatch(flagged.screen(), /Connect to a Foliwake server\?/);
  assert.deepEqual(calls.splice(0), [['signIn', 'https://flag.example'], ['choices', 'https://flag.example'], ['create', 'shop', 'https://flag.example']]);
  const preset = terminalIO(w.cwd, w.env, [[/Site on http:\/\/localhost:8098/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'f', ...given }, { ...preset.io, connector: fakeConnector(calls, { preset: 'http://localhost:8098' }) }), 0, preset.err());
  assert.deepEqual(calls.splice(0), [['choices', 'http://localhost:8098'], ['create', 'shop', 'http://localhost:8098']]);
});

test('create without a terminal: nothing asked; --create-site / --link-site run with --server, else the server site create chooses', async () => {
  const w = await ws();
  const calls = [];
  const given = { template: 'minimal', site: 'shop', react: false, storybook: false, git: true };
  const plain = plainIO(w.cwd, w.env);
  assert.equal(await runCreate({ folder: 'a', ...given }, { ...plain.io, connector: fakeConnector(calls) }), 0, plain.err());
  assert.match(plain.out(), /To publish it: sign in with `foliwake login`/);
  assert.equal(await runCreate({ folder: 'b', ...given, createSite: true }, { ...plainIO(w.cwd, w.env).io, connector: fakeConnector(calls) }), 0);
  assert.equal(await runCreate({ folder: 'c', ...given, linkSite: 'old', server: 'https://flag.example' }, { ...plainIO(w.cwd, w.env).io, connector: fakeConnector(calls) }), 0);
  assert.deepEqual(calls, [['create', 'shop', null], ['link', 'old', 'https://flag.example']], 'no sign-in and no question without a terminal');
});
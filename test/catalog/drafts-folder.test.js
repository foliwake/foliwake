// The drafts folder of a project (docs/contracts/media-catalog.md §6.3): the usual place without a setting; with
// `draftPicturesDir` the folder it names and no other, which may be in another repository than the code. What the
// loader refuses, what stands at the folder's place, what is left at the usual one, and what the open CLI is told.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';

import { draftsFolderOf, formerDraftsOf, listDrafts, localDrafts, observeDrafts } from '../../dist/catalog/index.js';
import { engineRuntime } from '../../dist/cli/engine-runtime.js';
import { draftsLines } from '../../dist/cli/process/dev-drafts-lines.js';
import { ConfigError, chooseSite, loadProjectConfig } from '../../dist/sites/config.js';
import { needsNoTrust } from '../../dist/shared/config-trust-free.js';
import { markdownFiles } from '../../dist/sources/content-root.js';
import { page } from './asset-site.js';
import { DRAFTS, png, write } from './draft-site.js';

const HERE = process.cwd();
const BESIDE = `../lessons/${DRAFTS}`;
const NAME = 'signs/arm';

let root;
let mine;
let folder;
let code;
before(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-drafts-folder-')));
  mine = await png(40, 3);
});
after(() => rm(root, { recursive: true, force: true }));
beforeEach(async () => {
  folder = await mkdtemp(path.join(root, 'project-'));
  code = path.join(folder, 'code');
  await mkdir(code);
  await write(folder, 'lessons/a.md', page('a', `![arm](asset:${NAME})`));
});
afterEach(() => {
  process.chdir(HERE);
  delete process.env.FOLIWAKE_CONFIG;
});

const source = (at, id = 'content') => ({ id, plugin: 'local-markdown', owns: ['/'], settings: { root: at } });

/** A project in code/ whose pages are in lessons/ beside it. */
async function configure(more, file = 'foliwake.config.json') {
  const site = { id: 'docs', code: { root: '.' }, sources: [source('../lessons')], ...more };
  return write(code, file, JSON.stringify({ version: 1, sites: [site] }));
}
const siteOf = async (more) => chooseSite(await loadProjectConfig({ file: await configure(more), env: {} }));
const refusal = async (more) => {
  const error = await siteOf(more).then(
    () => assert.fail('expected a ConfigError'),
    (each) => each,
  );
  assert.ok(error instanceof ConfigError, error.stack);
  return error.problems.join('\n');
};
const readIn = async (drafts) => (await localDrafts(drafts).read([NAME])).get(NAME) ?? null;

test('without the setting the usual place below the code root, named as before', async () => {
  const site = await siteOf({});
  assert.equal('draftPicturesDir' in site, false);
  const drafts = draftsFolderOf(site);
  assert.deepEqual([drafts.path, drafts.shown, drafts.isNamed], [path.join(code, DRAFTS), DRAFTS, false]);
  assert.equal(formerDraftsOf(site), null);
  assert.equal(await readIn(drafts), null);
  await write(code, `${DRAFTS}/${NAME}.png`, mine);
  assert.equal((await readIn(drafts)).file, `${DRAFTS}/${NAME}.png`);
});

for (const [how, value] of [
  ['relative to the file', () => BESIDE],
  ['absolute', () => path.join(folder, 'lessons', DRAFTS)],
]) {
  test(`a folder beside the content, ${how}: its files are the drafts, and only they`, async () => {
    const drafts = draftsFolderOf(await siteOf({ draftPicturesDir: value() }));
    await write(code, `${DRAFTS}/${NAME}.png`, Buffer.from('not this one'));
    assert.equal(await readIn(drafts), null, 'a folder that is not there yet has no drafts');
    assert.deepEqual([...observeDrafts(drafts).files], []);
    await write(folder, `lessons/${DRAFTS}/${NAME}.png`, mine);
    const found = await readIn(drafts);
    assert.deepEqual([found.kind, found.file], ['picture', `${BESIDE}/${NAME}.png`]);
    assert.deepEqual(await found.read(), mine);
    assert.deepEqual([...observeDrafts(drafts).files.keys()], [found.file]);
  });
}

/** What stands at the place of the named folder, or below it, and what is said of the name. */
const IN_PLACE = {
  'the folder is a link': [(at) => symlink(path.join(folder, 'elsewhere'), at), /drafts is a link/, /is a link/],
  'the folder is a file': [(at) => writeFile(at, 'x'), /drafts is no folder/, /is no folder/],
  'a folder in it is a link': [
    async (at) => {
      await mkdir(at);
      await symlink(path.join(folder, 'elsewhere/signs'), path.join(at, 'signs'));
    },
    ...[/drafts\/signs is a link/, null],
  ],
};
for (const [what, [put, says, warns]] of Object.entries(IN_PLACE)) {
  test(`${what}: an error of the name, and never "no drafts"`, async () => {
    await write(folder, `elsewhere/${NAME}.png`, mine);
    const drafts = draftsFolderOf(await siteOf({ draftPicturesDir: BESIDE }));
    await mkdir(path.dirname(drafts.path));
    await put(drafts.path);
    const found = await readIn(drafts);
    assert.equal(found.kind, 'bad');
    assert.match(found.message, says);
    const { notes, warnings } = draftsLines(drafts, null);
    if (warns === null) return assert.deepEqual([notes.length, warnings], [1, []]);
    assert.deepEqual([notes, warnings.length], [[], 1]);
    assert.match(warnings[0], warns);
  });
}

test('what is above the named folder may be behind a link, as the code root may', async () => {
  await write(folder, `lessons/${DRAFTS}/${NAME}.png`, mine);
  await symlink(path.join(folder, 'lessons'), path.join(folder, 'mine'));
  const drafts = draftsFolderOf(await siteOf({ draftPicturesDir: `../mine/${DRAFTS}` }));
  assert.equal((await readIn(drafts)).kind, 'picture');
});

const REFUSED = {
  'no text': [5, /must name a folder/],
  'an empty text': [' ', /must name a folder/],
  'the content folder': ['../lessons', /holds the content source "content"/],
  'a folder around the content': ['..', /holds the content source "content"/],
  'a plain folder in the content': ['../lessons/drafts', /inside the content source "content".*hidden folder/],
  'a way through a link into the content': ['../linked/drafts', /inside the content source "content"/],
  'the code root': ['.', /holds the site code/],
  'a folder of the released code': ['./styles/drafts', /inside styles\/ of the site code/],
};
for (const [what, [value, says]] of Object.entries(REFUSED)) {
  test(`the loader refuses ${what}`, async () => {
    await symlink(path.join(folder, 'lessons'), path.join(folder, 'linked'));
    assert.match(await refusal({ draftPicturesDir: value }), says);
  });
}

test('a folder of its own in the project, or outside of it, is taken', async () => {
  for (const value of ['./drafts', '../pictures', '../lessons/.drafts']) {
    const { draftPicturesDir } = await siteOf({ draftPicturesDir: value });
    assert.equal(draftPicturesDir, path.join(code, value));
  }
});

test('sources pass over the hidden folder beside the pages', async () => {
  await write(folder, `lessons/${DRAFTS}/note.md`, page('n', 'A note beside the drafts.'));
  assert.deepEqual(await markdownFiles(path.join(folder, 'lessons')), ['a.md']);
});

test('the setting asks for no trust: it sends nothing', async () => {
  assert.equal(needsNoTrust(await configure({ draftPicturesDir: BESIDE })), true);
});

test('pictures left at the usual place are named with it; the same folder by another way is not left', async () => {
  const site = await siteOf({ draftPicturesDir: BESIDE });
  const said = () => draftsLines(draftsFolderOf(site), formerDraftsOf(site));
  assert.deepEqual(said().warnings, []);
  assert.match(said().notes[0], /not there yet/);
  await write(code, `${DRAFTS}/${NAME}.png`, mine);
  const [line, ...others] = said().warnings;
  assert.deepEqual(others, []);
  assert.ok(line.startsWith(`1 draft picture(s) left in ${path.join(code, DRAFTS)}: not shown`), line);
  assert.equal(listDrafts(draftsFolderOf(site)).files.length, 0);

  await rm(path.join(code, '.foliwake'), { recursive: true });
  await write(folder, `lessons/${DRAFTS}/${NAME}.png`, mine);
  await symlink(path.join(folder, 'lessons/.foliwake'), path.join(code, '.foliwake'));
  assert.deepEqual(said().warnings, []);
});

/** What the open CLI is told, asked from `cwd`. */
async function told(cwd, { env, ...options } = {}) {
  process.chdir(cwd);
  if (env) process.env.FOLIWAKE_CONFIG = env;
  return engineRuntime.projectDrafts({ config: undefined, site: undefined, ...options });
}

test('the open CLI is told the folder from where it runs: --config, FOLIWAKE_CONFIG, the project here', async () => {
  const file = await configure({ draftPicturesDir: BESIDE }, 'my.json');
  const expected = { shown: `lessons/${DRAFTS}`, isNamed: true };
  for (const how of [{ config: 'code/my.json' }, { env: file }, { config: file, site: 'on-the-server' }]) {
    const { drafts, former, codeRoot } = await told(folder, how);
    assert.deepEqual({ shown: drafts.shown, isNamed: drafts.isNamed }, expected);
    assert.deepEqual([drafts.path, codeRoot], [path.join(folder, 'lessons', DRAFTS), code]);
    assert.equal(former.shown, `code/${DRAFTS}`);
    delete process.env.FOLIWAKE_CONFIG;
  }
  await configure({ draftPicturesDir: BESIDE });
  assert.equal((await told(code)).drafts.shown, BESIDE);
});

test('the usual place is told from where the command runs too, with its state folder guarded', async () => {
  const file = await configure({}, 'my.json');
  const { drafts, former } = await told(folder, { config: file });
  assert.deepEqual([drafts.shown, drafts.isNamed, former], [`code/${DRAFTS}`, false, null]);
  assert.deepEqual(
    drafts.guarded.map(({ shown }) => shown),
    ['code/.foliwake', `code/${DRAFTS}`],
  );
  await write(folder, `state/drafts/${NAME}.png`, mine);
  await symlink(path.join(folder, 'state'), path.join(code, '.foliwake'));
  assert.match((await readIn(drafts)).message, /code\/\.foliwake\/drafts is a link, or behind one/);
});

test('without a configuration here the open CLI is told nothing', async () => {
  assert.equal(await told(folder), null);
});

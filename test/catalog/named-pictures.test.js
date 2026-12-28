// Where the working files of a project name items of the media catalog (src/cli/named-pictures.ts), as the open CLI asks
// the engine through its local runtime: what counts as a name is what the Markdown parser says, and every page or
// source that is not read is told.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { engineRuntime } from '../../dist/cli/engine-runtime.js';
import { buildSite } from '../../dist/content/index.js';
import { page } from './asset-site.js';
import { write } from './draft-site.js';

const ID = `~as_${'1'.repeat(20)}`;

let root;
let folder;
before(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-named-')));
});
after(() => rm(root, { recursive: true, force: true }));
beforeEach(async () => {
  folder = await mkdtemp(path.join(root, 'project-'));
});

const local = (at, more = {}) => ({
  ...{ id: 'content', plugin: 'local-markdown', owns: ['/'] },
  settings: { root: at },
  ...more,
});
const siteOf = (id, sources) => ({ id, code: { root: '.', repository: null }, sources, stateDir: './.foliwake' });

async function configure(...sites) {
  const file = path.join(folder, 'foliwake.config.json');
  await writeFile(file, JSON.stringify({ version: 1, sites }));
  return file;
}

/** What is found, with files as they are below the project. */
async function namedIn(config, more = {}) {
  const found = await engineRuntime.namedPictures({ config, site: undefined, content: undefined, ...more });
  const below = (file) => path.relative(folder, path.resolve(file));
  const moved = (rows) => rows.map((row) => ({ ...row, file: below(row.file) }));
  return { ...found, named: moved(found.named), unread: moved(found.unread) };
}
const places = ({ named }) => named.map(({ name, file, line }) => `${file}:${line} ${name}`);

const WAYS = [
  '![arm](asset:signs/arm)',
  '![][later]',
  `Text ![arm](asset:${ID}) in a line.`,
  '```\n![arm](asset:in/code)\n```',
  '`![arm](asset:in/code)`',
  '[a link](asset:in/link)',
  '[later]: asset:signs/former',
  '```component\nname: hero\ntitle: T\nimage:\n  src: asset:signs/hero\n  alt: x\n```',
];

test('every way a page names an item, by the reading of the Markdown parser, with its line', async () => {
  const config = await configure(siteOf('docs', [local('./content')]));
  await write(folder, 'content/a.md', page('a', WAYS.join('\n\n'), 'image: asset:signs/cover\n'));
  await write(folder, 'content/.hidden.md', page('h', WAYS[0]));
  await write(folder, 'content/notes.txt', WAYS[0]);
  const found = await namedIn(config);
  assert.deepEqual(places(found), [
    'content/a.md:5 signs/cover',
    'content/a.md:10 signs/arm',
    'content/a.md:12 signs/former',
    `content/a.md:14 ${ID}`,
    'content/a.md:22 in/link',
    'content/a.md:26 signs/hero',
  ]);
  assert.deepEqual(found.named[0].page, { id: 'a', path: '/a' });
  assert.deepEqual([found.pages, found.unread, found.elsewhere], [1, [], []]);
  const built = await buildSite({ cwd: folder, contentRoot: path.join(folder, 'content') });
  const names = built.pages[0].assetNames.map(({ reference }) => reference);
  assert.deepEqual(
    names,
    found.named.map(({ name }) => `asset:${name}`),
    'a build reads the same names',
  );
});

test('the content may be in another folder than the code; --content stands in for the sources', async () => {
  const code = path.join(folder, 'code');
  await write(folder, 'lessons/ru/a.md', page('a', WAYS[0]));
  await write(folder, 'other/b.md', page('b', WAYS[0]));
  const sites = [siteOf('docs', [local('../lessons')])];
  const config = await write(code, 'foliwake.config.json', JSON.stringify({ version: 1, sites }));
  assert.deepEqual(places(await namedIn(config)), ['lessons/ru/a.md:9 signs/arm']);
  const instead = await namedIn(config, { content: path.join(folder, 'other') });
  assert.deepEqual(places(instead), ['other/b.md:9 signs/arm']);
});

test('metadata of a section is no picture, and the default dialect of the site code decides that', async () => {
  const config = await configure(siteOf('docs', [local('./content')]));
  const body = `:::section-metadata\n\nstyle: dark\n\n:::\n\n${WAYS[0]}`;
  await write(folder, 'content/a.md', page('a', body));
  await write(folder, 'site.yaml', 'authoring: blocks-v3\n');
  assert.deepEqual(places(await namedIn(config)), ['content/a.md:15 signs/arm']);
});

test('what cannot be read is told: a page, a part of one, a folder, a source that is not here', async () => {
  const drive = { id: 'drive', plugin: 'google-docs', owns: ['/drive'], settings: {} };
  const gone = local('./gone', { id: 'gone', owns: ['/gone'] });
  const config = await configure(siteOf('docs', [local('./content', { owns: ['/a'] }), gone, drive]));
  const component = (yaml) => `\`\`\`component\n${yaml}\n\`\`\``;
  await write(folder, 'content/binary.md', Buffer.from([0xff, 0xfe, 0x00]));
  await write(folder, 'content/fence.md', page('f', `${WAYS[0]}\n\n${component('name: [')}`));
  await write(folder, 'content/front.md', '---\nid: [\n---\n\n![](asset:signs/arm)\n');
  await write(folder, 'content/open.md', '---\nimage: asset:signs/arm\n');
  const found = await namedIn(config);
  const unread = found.unread.map(({ file, line }) => [file, line]);
  assert.deepEqual(unread, [
    ['content/binary.md', null],
    ['content/fence.md', 11],
    ['content/front.md', 2],
    ['content/open.md', 1],
    ['gone', null],
  ]);
  assert.ok(found.unread.every(({ why }) => why.length > 0));
  assert.deepEqual(places(found), ['content/fence.md:9 signs/arm', 'content/front.md:5 signs/arm']);
  assert.deepEqual(found.elsewhere, [{ source: 'drive', plugin: 'google-docs' }]);
});

test('a folder that may not be read is told, not passed over', { skip: process.getuid?.() === 0 }, async () => {
  const config = await configure(siteOf('docs', [local('./content')]));
  await write(folder, 'content/a.md', page('a', WAYS[0]));
  await write(folder, 'content/closed/b.md', page('b', WAYS[0]));
  await chmod(path.join(folder, 'content/closed'), 0);
  try {
    const { unread } = await namedIn(config);
    assert.deepEqual(
      unread.map(({ file }) => file),
      ['content'],
    );
    assert.match(unread[0].why, /EACCES/);
  } finally {
    await chmod(path.join(folder, 'content/closed'), 0o755);
  }
});

test('the only site is taken whatever it is called on the server; one of several is named', async () => {
  await write(folder, 'content/a.md', page('a', WAYS[0]));
  const one = await configure(siteOf('here', [local('./content')]));
  assert.equal((await namedIn(one, { site: 'on-the-server' })).named.length, 1);
  const two = await configure(siteOf('a', [local('./content')]), {
    ...siteOf('b', [local('./content')]),
    stateDir: './.foliwake-b',
  });
  assert.equal((await namedIn(two, { site: 'b' })).named.length, 1);
  await assert.rejects(namedIn(two), /choose one/);
  await assert.rejects(namedIn(two, { site: 'c' }), /unknown site "c"/);
});

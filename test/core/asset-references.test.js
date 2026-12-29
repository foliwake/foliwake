// Whether the `asset:` references of a project's working files lead to something (src/cli/asset-references.ts,
// docs/contracts/media-catalog.md §6.2), as the open CLI asks the engine through its local runtime: a folder linked to
// a real server, whose answers are those of `page check` for the same files, with the name each is about.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';

import { projectAssetLink } from '../../dist/cli/asset-link.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { engineRuntime } from '../../dist/cli/engine-runtime.js';
import { createOperatorCaller } from '../../dist/core/index.js';
import { buildSite } from '../../dist/content/index.js';
import { page } from '../catalog/asset-site.js';
import { draft, write } from '../catalog/draft-site.js';
import { mediaSites, newRequest, placed, png } from './media-site.js';

const T = { timeout: 60_000 };
const MP3 = Buffer.from('a recording');

let t;
let root;
let folder;
let arm;
const env = {};
const setEnv = (values) => {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};

before(async () => {
  t = await mediaSites({ ids: ['a'] });
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-references-')));
  const { media } = t.author;
  const create = async (at, colour, more = {}) => {
    const file = await t.upload('a', await png(30, 20, colour));
    return (await media.create({ site: 'a', request: newRequest(), path: at, file, ...more })).item;
  };
  const change = (item) => ({ site: 'a', request: newRequest(), item: `~${item.id}`, rev: item.rev });
  const former = await create('signs/former', '#aa1111', { alt: 'An arm.' });
  arm = (await media.move({ ...change(former), to: 'signs/arm' })).item;
  await create('signs/plain', '#11aa11');
  await media.trash(change(await create('signs/thrown', '#1111aa')));
  await placed(t, 'voice/talk', MP3, { ext: 'mp3' });
  for (const name of ['FOLIWAKE_SERVER', 'FOLIWAKE_TOKEN', 'FOLIWAKE_CONFIG_DIR']) env[name] = process.env[name];
});
after(async () => {
  await t?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  folder = await mkdtemp(path.join(root, 'project-'));
  setEnv({ FOLIWAKE_SERVER: t.api.base, FOLIWAKE_TOKEN: t.key });
});
afterEach(() => setEnv(env));

const local = (at, more = {}) => ({
  ...{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: at } },
  ...more,
});

/** A project with these sources, linked to site `a` of the server. */
async function project({ sources = [local('./content')], isLinked = true, linkedTo = 'a' } = {}) {
  const site = { id: 'docs', code: { root: '.', repository: null }, sources, stateDir: './.foliwake' };
  const file = await write(folder, 'foliwake.config.json', JSON.stringify({ version: 1, sites: [site] }));
  const link = { server: t.api.base, site: linkedTo, org: 'default' };
  if (isLinked) await write(folder, '.foliwake/connection.json', JSON.stringify(link));
  return file;
}

const below = (file) => path.relative(folder, path.resolve(file));
/** What is said, with files as they are below the project. */
async function checked(config, more = {}) {
  const said = await engineRuntime.assetReferences({ config, site: 'a', content: undefined, ...more });
  const moved = (rows) => rows.map((row) => ({ ...row, file: below(row.file) }));
  return { ...said, problems: moved(said.problems), former: moved(said.former), unread: moved(said.unread) };
}
const placesOf = (rows) => rows.map(({ name, file, line }) => `${file}:${line} ${name}`);
const codesOf = ({ problems }) => problems.map(({ code, name, line }) => `${line} ${name} ${code}`);

const unreadIn = ({ unread }) => unread.map(({ file, line }) => `${file}:${line}`);

/** What `page check` says of the same files. */
async function pageCheck(config) {
  const runtime = createCliRuntime({ configFile: config, contentFolder: null, debug: false });
  Object.assign(runtime, { answersStayLocal: true, assetLink: projectAssetLink });
  return createOperatorCaller(runtime).content.validate({ site: 'docs', input: { kind: 'workspace' } });
}

const WRONG = [
  '![x](asset:signs/arn) and ![x](asset:signs/arn)', // 10
  '![x](asset:signs/thrown)',
  '![x](asset:voice/talk)',
  '[a sign](asset:signs/arm)',
  '![x](asset:Signs/Arm)',
  '![](asset:signs/plain)', // 20
  '```component\nname: hero\ntitle: T\nimage:\n  src: asset:signs/no-hero\n  alt: x\n```',
];
const RIGHT = [
  '![](asset:signs/arm)',
  '![][later] and [listen](asset:voice/talk)',
  '![ ](asset:signs/plain)',
  '```\n![x](asset:in/code)\n```',
  '[later]: asset:signs/former',
];

test('each wrong reference is told with its name, as page check tells it', T, async () => {
  const config = await project();
  await write(folder, 'content/a.md', page('a', WRONG.join('\n\n'), 'image: asset:signs/no-cover\n'));
  const said = await checked(config);
  assert.deepEqual(codesOf(said), [
    '1 signs/no-cover CONTENT_ASSET_UNKNOWN',
    '10 signs/arn CONTENT_ASSET_UNKNOWN',
    '10 signs/arn CONTENT_ASSET_UNKNOWN',
    '12 signs/thrown CONTENT_ASSET_TRASHED',
    '14 voice/talk CONTENT_ASSET_KIND',
    '16 signs/arm CONTENT_ASSET_KIND',
    '18 Signs/Arm CONTENT_ASSET_INVALID',
    '20 signs/plain CONTENT_IMAGE_ALT_MISSING',
    '26 signs/no-hero CONTENT_ASSET_UNKNOWN',
  ]);
  assert.deepEqual([said.pages, said.references, said.complete], [1, 9, true]);
  assert.deepEqual(said.catalog, { state: 'answered', by: t.api.base });
  assert.match(said.problems[1].fix, /`asset:signs\/arm`/);
  assert.equal(said.problems.find(({ code }) => code === 'CONTENT_IMAGE_ALT_MISSING').severity, 'warning');

  const { diagnostics } = await pageCheck(config);
  const own = said.problems.map(({ name, ...diagnostic }) => diagnostic);
  const ofPage = diagnostics.filter(({ file }) => file === 'content/a.md');
  assert.deepEqual(own, ofPage, 'the same rows, in the same order');
});

test('any space before the scheme leaves the name with its row, as the lookup does', T, async () => {
  const config = await project();
  const spaces = ['&#160;', '&#8195;', '&#65279;', '&#32;'];
  await write(folder, 'content/a.md', page('a', spaces.map((space) => `![](${space}asset:signs/plain)`).join('\n\n')));
  const said = await checked(config);
  const { diagnostics } = await pageCheck(config);
  assert.deepEqual(
    said.problems.map(({ name, ...diagnostic }) => diagnostic),
    diagnostics.filter(({ file }) => file === 'content/a.md'),
  );
  assert.deepEqual(
    said.problems.map(({ name }) => name),
    spaces.map(() => 'signs/plain'),
  );
});

const V2 = 'authoring: blocks-v2\n';
const NAME = '![x](asset:signs/arn)';
const PLACES = {
  'the body': [NAME],
  'a sentence': [`Beside ${NAME} the words.`],
  'a table': [`| A |\n| --- |\n| ${NAME} |`],
  'an image field of a block': [`:::photo\n\n${NAME}\n\n:::`, 'authoring: blocks-v2\n'],
  'the text of a block': [`:::card\n\nBeside ${NAME} the words.\n\n:::`, 'authoring: blocks-v2\n'],
  'a hero in Markdown': [`:::hero\n\n## T\n\nText.\n\n${NAME}\n\n:::`, 'authoring: blocks-v1\n'],
};

for (const [place, [body, fields]] of Object.entries(PLACES)) {
  test(`a wrong name in ${place} is told once, and no other part of the page is called unread`, T, async () => {
    const config = await project();
    const block = (name, type) => JSON.stringify({ fields: [{ name, type }] });
    await write(folder, 'components/photo/photo.json', block('picture', 'image'));
    await write(folder, 'components/card/card.json', block('caption', 'text'));
    await write(folder, 'content/a.md', page('a', body, fields));
    const { problems, unread, complete } = await checked(config);
    assert.deepEqual(
      [problems.map(({ name, code }) => `${name} ${code}`), unread, complete],
      [['signs/arn CONTENT_ASSET_UNKNOWN'], [], true],
    );
  });
}

test('a link that the page leaves out is told, as page check tells it', T, async () => {
  const config = await project();
  await write(folder, 'content/a.md', page('a', '| A |\n| --- |\n| one | [m](asset:voice/talk) |'));
  assert.deepEqual(codesOf(await checked(config)), ['11 voice/talk CONTENT_ASSET_NOT_LINKED']);
});

test('what is right is not told; a former name is, with the present one', T, async () => {
  const config = await project();
  await write(folder, 'content/a.md', page('a', RIGHT.join('\n\n')));
  await write(folder, 'content/b.md', page('b', `![x](asset:~${arm.id})`));
  const said = await checked(config);
  assert.deepEqual([said.problems, said.unread, said.complete], [[], [], true]);
  assert.deepEqual([said.pages, said.references], [2, 5]);
  assert.deepEqual(said.former, [{ name: 'signs/former', path: 'signs/arm', file: 'content/a.md', line: 11 }]);
});

test('a picture that only a draft here has is a problem, as for a preview', T, async () => {
  const config = await project();
  await draft(folder, 'signs/new.png', await png(9, 9, '#123456'));
  await write(folder, 'content/a.md', page('a', '![x](asset:signs/new)'));
  assert.deepEqual(codesOf(await checked(config)), ['9 signs/new CONTENT_ASSET_UNKNOWN']);
});

test('several folders, --content in their place, and a source that is not here', T, async () => {
  const drive = { id: 'drive', plugin: 'google-docs', owns: ['/drive'], settings: {} };
  const more = local('./more', { id: 'more', owns: ['/b'] });
  const config = await project({ sources: [local('./content', { owns: ['/a'] }), more, drive] });
  await write(folder, 'content/a.md', page('a', '![x](asset:signs/arn)'));
  await write(folder, 'more/b.md', page('b', '![x](asset:signs/gone)'));
  await write(folder, 'other/c.md', page('c', '![x](asset:signs/away)'));
  const said = await checked(config);
  assert.deepEqual(placesOf(said.problems), ['content/a.md:9 signs/arn', 'more/b.md:9 signs/gone']);
  assert.deepEqual(said.elsewhere, [{ source: 'drive', plugin: 'google-docs' }]);
  const instead = await checked(config, { content: path.join(folder, 'other') });
  assert.deepEqual([placesOf(instead.problems), instead.elsewhere], [['other/c.md:9 signs/away'], []]);
});

test('what the build does not come to is told as not checked, and the check as incomplete', T, async () => {
  const config = await project({
    sources: [local('./content', { owns: ['/a'] }), local('./gone', { id: 'gone', owns: ['/gone'] })],
  });
  const name = '![x](asset:signs/arm)';
  await write(folder, 'content/binary.md', Buffer.from([0xff, 0xfe, 0x00]));
  await write(
    folder,
    'content/block.md',
    page('block', `${name}\n\n:::nope\n\n${name}\n\n:::`, 'authoring: blocks-v2\n'),
  );
  await write(folder, 'content/fence.md', page('fence', '```component\nname: [\n```'));
  await write(folder, 'content/front.md', `---\nid: [\n---\n\n${name}\n`);
  await write(folder, 'content/good.md', page('good', '![x](asset:signs/arn)'));
  const said = await checked(config);
  assert.equal(said.complete, false);
  assert.deepEqual(codesOf(said), ['9 signs/arn CONTENT_ASSET_UNKNOWN'], 'the other pages are checked all the same');
  const unread = said.unread.map(({ file, line }) => `${file}:${line}`);
  assert.deepEqual(unread, [
    'gone:null',
    'content/binary.md:null',
    'content/block.md:1',
    'content/fence.md:10',
    'content/front.md:1',
    'content/front.md:2',
    'content/block.md:10',
    'content/block.md:14',
  ]);
  assert.match(said.unread.at(-1).why, /^"asset:signs\/arm" was not checked/);
});

test('without an answer nothing is called right: no link, no sign-in, no server', T, async () => {
  await write(folder, 'content/a.md', page('a', '![x](asset:signs/arm)\n\n![x](asset:Bad/Name)'));
  const unanswered = async (config, why) => {
    const said = await checked(config);
    assert.deepEqual([said.catalog.state, said.complete], ['unanswered', false]);
    assert.match(said.catalog.why, why);
    assert.deepEqual(codesOf(said), ['9 signs/arm CONTENT_ASSET_UNCHECKED', '11 Bad/Name CONTENT_ASSET_INVALID']);
    assert.deepEqual(unreadIn(said), ['content/a.md:9']);
    assert.match(said.unread[0].why, /nobody could be asked/);
  };
  await unanswered(await project({ isLinked: false }), /not linked to a site/);
  const config = await project();
  setEnv({ FOLIWAKE_TOKEN: 'fwk_revoked' });
  await unanswered(config, /the server gave no answer/);
});

test('pages without a name ask nobody', T, async () => {
  const config = await project({ isLinked: false });
  await write(folder, 'content/a.md', page('a', 'No pictures.'));
  const { catalog, complete, references } = await checked(config, { site: undefined });
  assert.deepEqual([catalog, complete, references], [{ state: 'not-asked' }, true, 0]);
});

const HERO = (src) => `\`\`\`component\nname: hero\ntitle: T\nimage:\n  src: ${src}\n  alt: x\n\`\`\``;
const STEP = 'steps:\n  - id: s\n    title: S\n    body: "[x](asset:voice/talk)"';
const LESSON = `\`\`\`component\nname: lesson\nlessonId: l\n${STEP}\n\`\`\``;
const LISTEN = '[Listen](asset:voice/talk)';
/** Body, the rest of the front matter, and the lines of what was not checked. */
const NOT_CHECKED = {
  'links of a page that stops, one of them wrong': [
    `${LISTEN}\n\n[x](asset:Bad/Name)\n\n:::nope\n\nx\n\n:::`,
    V2,
    [1, 10, 12],
  ],
  'a link of a page with another error': [`${LISTEN}\n\n![x](asset:signs/arn)`, '', [9]],
  'a link around a wrong picture': [`[![x](asset:signs/arn) Listen](asset:voice/talk)`, '', [9]],
  'an image of a component that is no mapping': [
    '```component\nname: hero\ntitle: T\nimage: asset:signs/arn\n```',
    '',
    [12],
  ],
  'a component in a list': [`- ${HERO('asset:signs/arn').replaceAll('\n', '\n  ')}`, '', [9]],
  'a component with more after its name': [HERO('asset:signs/arn').replace('component', 'component hero'), '', [9]],
  'raw HTML': ['<img src="asset:signs/arn">', '', [9]],
  'a list of page images': ['Text.', 'image: [asset:signs/arn]\n', [1]],
};

for (const [what, [body, fields, lines]] of Object.entries(NOT_CHECKED)) {
  test(`not checked to the end, so told as that: ${what}`, T, async () => {
    const config = await project();
    await write(folder, 'content/a.md', page('a', body, fields));
    const said = await checked(config);
    const expected = lines.map((line) => `content/a.md:${line}`);
    assert.deepEqual([unreadIn(said), said.complete], [expected, false], JSON.stringify(said));
  });
}

/** What a page writes, and the name, line and code that is told. */
const REFUSED = {
  'a link in letters of another case': ['[x](Asset:voice/talk)', 'voice/talk 9 CONTENT_URL_SCHEME'],
  'a link with an entity in its scheme': ['[x](ASSET&#58;voice/talk)', 'voice/talk 9 CONTENT_URL_SCHEME'],
  'a picture in letters of another case': ['![x](Asset:signs/arm)', 'signs/arm 9 CONTENT_IMAGE_PATH'],
  'a link in the text of a component': [LESSON, 'voice/talk 15 CONTENT_URL_SCHEME'],
  'such a link with an entity': [LESSON.replace('asset:', 'asset&#58;'), 'voice/talk 15 CONTENT_URL_SCHEME'],
};

for (const [what, [body, expected]] of Object.entries(REFUSED)) {
  test(`refused by the validator, and told with its name: ${what}`, T, async () => {
    const config = await project();
    await write(folder, 'content/a.md', page('a', body));
    const { problems, references, unread } = await checked(config);
    assert.deepEqual(
      problems.map(({ name, line, code }) => `${name} ${line} ${code}`),
      [expected],
    );
    assert.deepEqual([references, unread], [1, []]);
  });
}

/** A lesson whose text is written as `scalar`, a YAML scalar at the indentation of its key. */
const lessonOf = (scalar) =>
  `\`\`\`component\nname: lesson\nlessonId: l\nsteps:\n  - id: s\n    title: S\n    body: ${scalar}\n\`\`\``;
const SCALARS = {
  quoted: (parts) => `"${parts.join(' ')}"`,
  folded: (parts) => `>\n${parts.map((part) => `      ${part}\n`).join('')}`,
  literal: (parts) => `|\n${parts.map((part) => `      ${part}\n`).join('')}`,
};
const [A, B, C] = ['[a](asset:voice/a)', '[b](Asset:voice/b)', '[c](asset&#58;voice/c)'];
const URL = 'CONTENT_URL_SCHEME';
/** The parts of a text, the names and codes that are told, and what is told as not read. */
const TEXTS = {
  'two wrong names': [[A, B], [`voice/a ${URL}`, `voice/b ${URL}`], 0],
  'three wrong names': [[C, A, B], [`voice/a ${URL}`, `voice/b ${URL}`, `voice/c ${URL}`], 0],
  'a name and a picture that is no reference': [[A, '![x](./picture.jpg)'], [`voice/a ${URL}`], 1],
  'a picture that would be one': [
    [A, '![x](asset:signs/arm)'],
    ['signs/arm COMPONENT_MARKDOWN_UNSUPPORTED', `voice/a ${URL}`],
    0,
  ],
};

for (const [style, scalarOf] of Object.entries(SCALARS)) {
  for (const [what, [parts, expected, left]] of Object.entries(TEXTS)) {
    test(`each name in one text is told as itself: ${what}, ${style}`, T, async () => {
      const config = await project();
      await write(folder, 'content/a.md', page('a', lessonOf(scalarOf(parts))));
      const { problems, unread, references, complete } = await checked(config);
      assert.deepEqual(problems.map(({ name, code }) => `${name} ${code}`).sort(), expected);
      assert.deepEqual([unread.length, references, complete], [left, expected.length, left === 0]);
    });
  }
}

test('the word of the scheme in a text of a component is no reference', T, async () => {
  const config = await project();
  await write(
    folder,
    'content/a.md',
    page('a', HERO('asset:signs/arm').replace('title: T', 'title: "asset:signs/arn"')),
  );
  const { problems, references, complete } = await checked(config);
  assert.deepEqual([problems, references, complete], [[], 1, true]);
});

test('a page with an error that is about no reference is not checked to the end', T, async () => {
  const config = await project();
  await write(folder, 'content/a.md', page('a', 'Text.\n\n![x](./gone.png)'));
  const said = await checked(config);
  assert.deepEqual([said.problems, unreadIn(said), said.complete], [[], ['content/a.md:11'], false]);
});

test('a wrong picture in a link is told once, beside the link', T, async () => {
  const config = await project();
  await write(folder, 'content/a.md', page('a', '[![x](asset:signs/arn) Listen](asset:voice/talk)'));
  assert.deepEqual(codesOf(await checked(config)), ['9 signs/arn CONTENT_ASSET_UNKNOWN']);
});

test('a name in a component that was not built is not taken for the same name in a later one', T, async () => {
  const config = await project();
  const good = HERO('asset:signs/arm');
  await write(
    folder,
    'content/a.md',
    page('a', `:::hero\n\n## T\n\n${good}\n\n:::\n\n${good}`, 'authoring: blocks-v1\n'),
  );
  const said = await checked(config);
  assert.deepEqual(
    [unreadIn(said), said.complete],
    [['content/a.md:14', 'content/a.md:14'], false],
    JSON.stringify(said),
  );
});

test('pages that were read already are built from that reading, whatever became of the folder', T, async () => {
  const file = path.join(folder, 'gone/a.md');
  const reading = new Map([[file, { text: page('a', '![x](asset:signs/arm)') }]]);
  const { pages } = await buildSite({ cwd: folder, contentRoot: path.join(folder, 'gone'), reading });
  assert.deepEqual(
    pages.map(({ source, id, assetNames }) => [source, id, assetNames.map(({ occ }) => occ)]),
    [['a.md', 'a', ['body:image:1']]],
  );
});

test('each page is read once, for its names and for the build alike', T, async (context) => {
  const config = await project();
  const file = await write(folder, 'content/a.md', page('a', '![x](asset:signs/arm)'));
  const { readFile } = fs;
  let reads = 0;
  context.mock.method(fs, 'readFile', (at, ...more) => {
    if (at === file) reads += 1;
    return readFile(at, ...more);
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await checked(config)).complete, true);
    assert.equal(reads, 1);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a folder of another site, or of another server, is no answer about the one that is meant', T, async () => {
  await write(folder, 'content/a.md', page('a', '![x](asset:signs/arm)'));
  const other = await project({ linkedTo: 'b' });
  const said = await checked(other);
  assert.deepEqual(said.catalog, { state: 'other-site', site: 'b', by: t.api.base });
  assert.deepEqual([said.complete, unreadIn(said)], [false, ['content/a.md:9']]);
  const own = await project();
  const server = 'https://cms.example.com';
  assert.equal((await checked(own, { server })).catalog.state, 'other-site');
  assert.equal((await checked(own, { server: `${t.api.base}/` })).complete, true);
  assert.equal((await checked(own, { site: undefined })).complete, true);
});

test('whose files they are is known without a sign-in, and asked for before the names', T, async () => {
  await write(folder, 'content/a.md', page('a', 'No pictures.'));
  const other = await project({ linkedTo: 'b' });
  setEnv({ FOLIWAKE_TOKEN: undefined, FOLIWAKE_CONFIG_DIR: path.join(folder, 'no-sign-in') });
  const said = await checked(other);
  assert.deepEqual([said.catalog, said.complete], [{ state: 'other-site', site: 'b', by: t.api.base }, false]);
  const own = await checked(await project());
  assert.deepEqual([own.catalog.state, own.complete], ['not-asked', true]);
});

test('a folder that does not say of which site it is, is no answer about one', T, async () => {
  await write(folder, 'content/a.md', page('a', 'No pictures.'));
  const config = await project({ isLinked: false });
  const said = await checked(config);
  assert.deepEqual([said.catalog.state, said.complete], ['unanswered', false]);
  assert.match(said.catalog.why, /not linked to a site/);
});

test('a site whose storage is at hand is on the server it is linked to, and on no other', T, async () => {
  const config = t.project.file;
  const { codeRoot } = await t.runtime.siteSettings('a');
  const asOf = async (server) => (await checked(config, { server })).catalog.state;
  assert.equal(await asOf(t.api.base), 'other-site', 'it is linked to none');
  const link = path.join(codeRoot, '.foliwake/connection.json');
  await write(codeRoot, '.foliwake/connection.json', JSON.stringify({ server: t.api.base, site: 'a', org: 'default' }));
  try {
    assert.notEqual(await asOf(t.api.base), 'other-site');
    assert.equal(await asOf('https://cms.example.com'), 'other-site');
  } finally {
    await rm(link);
  }
});

test('another site is told also when the pages name nothing', T, async () => {
  await write(folder, 'content/a.md', page('a', 'No pictures.'));
  const { catalog, complete } = await checked(await project({ linkedTo: 'b' }));
  assert.deepEqual([catalog.state, complete], ['other-site', false]);
});

test('a site whose storage is at hand answers for itself alone', T, async () => {
  const config = t.project.file;
  const own = await checked(config);
  assert.ok(['answered', 'not-asked'].includes(own.catalog.state), JSON.stringify(own.catalog));
  assert.equal((await checked(config, { site: 'b' })).catalog.state, 'other-site');
});

test('nothing is written in the project', T, async () => {
  const config = await project();
  await write(folder, 'content/a.md', page('a', '![x](asset:signs/arm)\n\n![x](./own.png)'));
  await writeFile(path.join(folder, 'content/own.png'), await png(12, 12, '#654321'));
  await mkdir(path.join(folder, 'empty'));
  const before = await readdir(folder, { recursive: true });
  await checked(config);
  assert.deepEqual(await readdir(folder, { recursive: true }), before);
});

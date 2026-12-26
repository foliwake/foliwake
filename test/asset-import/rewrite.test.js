// `asset import --rewrite` (docs/contracts/media-catalog.md §13.4): the characters of each key change, wherever a key
// can stand on a page, and no other byte; a page is as planned or rewritten, never between; nothing is written when
// anything is not as the plan has it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { T, importSite, newPicture } from './import-site.js';

let t;
const art = {};
before(async () => {
  t = await importSite();
  for (const name of ['default/signs/yield', 'default/signs/yield-big', 'default/signs/stop', 'ge/signs/stop']) {
    art[name] = await newPicture();
  }
}, T);
after(() => t?.close());

const place = (file) => path.join(t.root, file);
const front = (id, fields = '') => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n${fields}---\n\n# ${id}\n\n`;

/** A page with `@key@` where a key is to be changed, as it is before or after; `country`: a prefix of the names. */
const written = (text) => text.replace(/@([^@]+)@/g, 'art:$1');
const renamed = (text, country = '') => text.replace(/@([^@]+)@/g, `asset:${country}$1`);

/** A plan of the folder, without the look at live: what live says does not matter here. */
const planned = async () => {
  const plan = await t.plan();
  const reasons = plan.blocked.map(({ code }) => code).filter((code) => code !== 'NOT_LIVE');
  assert.deepEqual(reasons, [], JSON.stringify(plan.blocked));
  return { ...plan, blocked: [] };
};

/** The folder of the pictures with these pages, id → text. */
async function folder(pages) {
  await t.write({ art, pages: {} });
  for (const [id, text] of Object.entries(pages)) await writeFile(place(`${id}.md`), text);
}

const FENCE = (value) => `\`\`\`component\nname: hero\ntitle: "art:signs/yield"\nimage:\n  src: ${value}\n  alt: A\n\`\`\``;

/** Where a key stands. */
const PLACES = {
  'an image': '![A](@signs/yield@)',
  'an image with a title and an alt text that say the key':
    '![art:signs/yield](@signs/yield@ "art:signs/yield")',
  'an image with its destination in angle brackets': '![A](<@signs/yield@>)',
  'one key several times, and one that begins like it':
    '![A](@signs/yield@) ![B](@signs/yield-big@)\n\n![C](@signs/yield@)',
  'a definition that two images share': '![A][s] and ![B][s]\n\n[s]: @signs/yield@ "art:signs/yield"',
  'an image in a link, a list and a quote':
    '[![A](@signs/yield@)](https://example.com/art:signs/yield)\n\n- one\n  - ![B](@signs/stop@)\n\n> ![C](@signs/stop@)',
  'an image in a table': '| a | b |\n| - | - |\n| x | ![A](@signs/yield@) |',
  'a component field': FENCE('@signs/yield@'),
  'a component field in quotes': FENCE('"@signs/yield@"  # art:signs/yield'),
  'beside keys in code, which stay':
    '![A](@signs/yield@) `![x](art:signs/yield)`\n\n```md\n![x](art:signs/yield)\n```\n\n    ![x](art:signs/yield)',
};

/** How the same page is stored. */
const FORMS = {
  'line feeds': (text) => `${text}\n`,
  'no final line end': (text) => text,
  'carriage returns and a byte order mark': (text) => `\uFEFF${text}\n`.replaceAll('\n', '\r\n'),
};

for (const [form, stored] of Object.entries(FORMS)) {
  test(`each place a key can stand, and nothing else: ${form}`, T, async () => {
    const pages = Object.entries(PLACES).map(([, body], at) => [`p${at}`, `${front(`p${at}`)}Ünïcode. ${body}`]);
    pages.push(['image', `${front('image', "image: '@signs/yield@' # art:signs/yield\n")}Text.`]);
    await folder(Object.fromEntries(pages.map(([id, text]) => [id, stored(written(text))])));
    const { rewritten } = await t.rewrite(await planned());
    assert.equal(rewritten.length, pages.length);
    for (const [id, text] of pages) assert.equal(await readFile(place(`${id}.md`), 'utf8'), stored(renamed(text)), id);
  });
}

test("a country's page names the country's picture, and a page without keys is not touched", T, async () => {
  const georgia = `${front('georgia', 'country: ge\n')}![A](@signs/stop@)\n`;
  const plain = `${front('plain')}No picture, \`art:signs/stop\`.\n`;
  await folder({ georgia: written(georgia), plain });
  const { mtimeMs } = await stat(place('plain.md'));
  await chmod(place('georgia.md'), 0o600);
  assert.deepEqual((await t.rewrite(await planned())).rewritten, ['georgia.md']);
  assert.equal(await readFile(place('georgia.md'), 'utf8'), renamed(georgia, 'ge/'));
  assert.equal((await stat(place('georgia.md'))).mode & 0o777, 0o600);
  assert.equal((await stat(place('plain.md'))).mtimeMs, mtimeMs);
});

/** A key that cannot be told to the character → its line. */
const ESCAPED = {
  'an entity': ['![A](art&#58;signs/yield)', 9],
  'a backslash': ['\n![A](art\\:signs/yield)', 10],
  'an escape of YAML': [FENCE('"\\x61rt:signs/yield"'), 9],
};
for (const [what, [body, line]] of Object.entries(ESCAPED)) {
  test(`a key written with ${what} is refused with its page and line`, T, async () => {
    const good = `${front('good')}![A](art:signs/yield)\n`;
    await folder({ good, late: `${front('late')}${body}\n` });
    await assert.rejects(t.rewrite(await planned()), new RegExp(`late\\.md, line ${line}: .*escaped`));
    assert.equal(await readFile(place('good.md'), 'utf8'), good);
  });
}

const THREE = Object.fromEntries(['a', 'b', 'c'].map((id) => [id, `${front(id)}![A](art:signs/yield)\n`]));
const states = async () => {
  const texts = await Promise.all(['a', 'b', 'c'].map((id) => readFile(place(`${id}.md`), 'utf8')));
  return texts.map((text) => (text.includes('asset:signs/yield') ? 'new' : 'old')).join(' ');
};

test('stopped after a page: the next run says which are done and goes on; a third has nothing to do', T, async () => {
  await folder(THREE);
  const plan = await planned();
  const stop = () => assert.fail('killed');
  await assert.rejects(t.rewrite(plan, { onPage: stop }), /killed/);
  assert.equal(await states(), 'new old old');
  await writeFile(place('.b.md.new'), 'half a pa');
  assert.deepEqual(await t.rewrite(plan), { rewritten: ['b.md', 'c.md'], before: ['a.md'], inGit: false });
  assert.equal(await states(), 'new new new');
  assert.deepEqual((await readdir(t.root)).filter((name) => name.endsWith('.new')), []);
  assert.deepEqual((await t.rewrite(plan)).rewritten, []);
});

/** What is not as the plan has it → what is done to the folder, and what is said. */
const REFUSED = {
  'a page changed': [() => writeFile(place('b.md'), `${THREE.b}More.\n`), /not as they were planned: b\.md/],
  'a page is gone': [() => rm(place('c.md')), /not as they were planned: c\.md/],
  'a page is new': [() => writeFile(place('d.md'), `${front('d')}Text.\n`), /no such page: d\.md/],
  'the manifest changed': [
    async () => writeFile(place('art-manifest.json'), `${await readFile(place('art-manifest.json'), 'utf8')}\n`),
    /manifests are not those/,
  ],
};
for (const [what, [spoil, message]] of Object.entries(REFUSED)) {
  test(`nothing is written when ${what}`, T, async () => {
    await folder(THREE);
    const plan = await planned();
    await spoil();
    await assert.rejects(t.rewrite(plan), message);
    assert.match(await readFile(place('a.md'), 'utf8'), /art:signs\/yield/);
  });
}

test('nothing is written when a place would not name its item', T, async () => {
  await folder(THREE);
  const plan = await planned();
  const uses = plan.uses.map((use) => (use.source === 'c.md' ? { ...use, occ: 'body:image:2' } : use));
  await assert.rejects(t.rewrite({ ...plan, uses }), /would not name the plan's item: c\.md \(body:image:2\)/);
  assert.equal(await states(), 'old old old');
});

test('a page a person saves meanwhile is left as it is', T, async () => {
  await folder(THREE);
  const plan = await planned();
  const onPage = (source) => source === 'a.md' && execFileSync('sh', ['-c', 'echo More >> "$0"', place('b.md')]);
  await assert.rejects(t.rewrite(plan, { onPage }), /b\.md was changed while this ran/);
  assert.equal(await states(), 'new old old');
  assert.equal(await readFile(place('b.md'), 'utf8'), `${THREE.b}More\n`);
});

test('a git working copy with changes is refused; what a stopped run wrote is none, nor is the plan', T, async () => {
  await folder(THREE);
  const who = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
  const git = (...words) => execFileSync('git', ['-C', t.root, ...who, ...words], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  const plan = await planned();
  const planFile = place('import.json');
  await writeFile(planFile, '{}');
  await writeFile(place('notes.txt'), 'mine');
  await assert.rejects(t.rewrite(plan, { planFile }), /has changes: notes\.txt/);
  await rm(place('notes.txt'));
  await assert.rejects(t.rewrite(plan, { planFile, onPage: () => assert.fail('killed') }), /killed/);
  assert.deepEqual((await t.rewrite(plan, { planFile })).before, ['a.md']);
  const changed = git('diff', '--numstat').trim().split('\n');
  assert.deepEqual(changed, ['1\t1\ta.md', '1\t1\tb.md', '1\t1\tc.md']);
  assert.equal(git('rev-list', '--count', 'HEAD').trim(), '1');
  await rm(place('.git'), { recursive: true });
});

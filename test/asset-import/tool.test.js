// The migration tool `foliwake asset import` without a server: what it changes in a page, that a stopped step goes on,
// and that a live page read as a preview page is equal to it only when the two show the same.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { composeReleasePage } from '@foliwake/release-formats/release-page';

import { applyPlan } from '../../dist/asset-import/apply.js';
import { makePlan } from '../../dist/asset-import/make-plan.js';
import { readPage, rewritten } from '../../dist/asset-import/rewrite-page.js';
import { rewritePages } from '../../dist/asset-import/rewrite.js';
import { asPreview } from '../../dist/asset-import/verify.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const front = (id, fields = '') => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n${fields}---\n\n# ${id}\n\n`;
const NAMES = { 'signs/yield': 'signs/yield', 'signs/yield-big': 'signs/yield-big', 'signs/stop': 'ge/signs/stop' };
/** `@key@` stands where a key is to be changed. */
const old = (text) => text.replace(/@([^@]+)@/g, 'art:$1');
const renamed = (text) => text.replace(/@([^@]+)@/g, (_, key) => `asset:${NAMES[key]}`);
const FENCE = (value) =>
  `\`\`\`component\nname: hero\ntitle: "art:signs/yield"\nimage:\n  src: ${value}\n  alt: A\n\`\`\``;

const PLACES = {
  'an image': '![A](@signs/yield@)',
  "a country's picture": '![A](@signs/stop@)',
  'an image whose title and alt text say the key': '![art:signs/yield](@signs/yield@ "art:signs/yield")',
  'a destination in angle brackets': '![A](<@signs/yield@>)',
  'one key several times, and one that begins like it':
    '![A](@signs/yield@) ![B](@signs/yield-big@)\n\n![C](@signs/yield@)',
  'a definition that two images share': '![A][s] and ![B][s]\n\n[s]: @signs/yield@ "art:signs/yield"',
  'an image in a link, a list and a quote':
    '[![A](@signs/yield@)](https://a.org/art:signs/yield)\n\n- one\n  - ![B](@signs/stop@)\n\n> ![C](@signs/stop@)',
  'an image in a table': '| a | b |\n| - | - |\n| x | ![A](@signs/yield@) |',
  'a component field': FENCE('@signs/yield@'),
  'a component field in quotes': FENCE('"@signs/yield@"  # art:signs/yield'),
  'beside keys in code':
    '![A](@signs/yield@) `![x](art:signs/yield)`\n\n```md\n![x](art:signs/yield)\n```\n\n    ![x](art:signs/yield)',
};
const FORMS = {
  'line feeds': (text) => `${text}\n`,
  'no final line end': (text) => text,
  'carriage returns and a byte order mark': (text) => `\uFEFF${text}\n`.replaceAll('\n', '\r\n'),
};
const change = (text) => rewritten(readPage(Buffer.from(text), null), null, NAMES).toString();

for (const [form, stored] of Object.entries(FORMS)) {
  test(`only the characters of a key change, wherever one stands: ${form}`, () => {
    const texts = Object.values(PLACES).map((body) => `${front('page')}Ünïcode.\n\n${body}`);
    texts.push(`${front('page', "image: '@signs/yield@' # art:signs/yield\n")}Text.`);
    for (const text of texts) assert.equal(change(stored(old(text))), stored(renamed(text)));
  });
}

const ESCAPED = {
  'an entity': ['![A](art&#58;signs/yield)', 9],
  'a backslash': ['\n![A](art\\:signs/yield)', 10],
  'an escape of YAML': [FENCE('"\\x61rt:signs/yield"'), 13],
};
for (const [what, [body, line]] of Object.entries(ESCAPED)) {
  test(`a key written with ${what} is refused with its line`, () =>
    assert.throws(() => change(`${front('page')}${body}\n`), new RegExp(`line ${line}: .*escaped`)));
}

describe('a folder', () => {
  let folder;
  let root;
  let planFile;
  let plan;
  const source = { id: 'lessons', settings: {}, mappings: [] };
  const art = { 'default/signs/yield': 'one', 'default/signs/stop': 'two', 'ge/signs/stop': 'three' };
  const place = (file) => path.join(root, file);
  const git = (...words) =>
    execFileSync('git', ['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...words], {
      encoding: 'utf8',
    });
  const PAGES = {
    a: `${front('a')}![A](art:signs/yield)\n`,
    b: `${front('b', 'country: ge\n')}![A](art:signs/stop)\n`,
    c: `${front('c')}![A](art:signs/stop) ![B](art:signs/yield)\n`,
    plain: `${front('plain')}No picture.\n`,
  };
  /** A catalog in memory; `killed`: the call that never comes back. */
  const catalog = (killed) => {
    const items = new Map();
    const die = (when, sum) => {
      if (killed?.when === when && killed.sha256 === sum) throw Object.assign(new Error('killed'), killed);
    };
    return {
      items,
      origin: 'http://server',
      site: 'a',
      resolve: async (names) =>
        names.map((name) => [...items.values()].find(({ id, path: at }) => name === `~${id}` || name === at) ?? null),
      planned: async (files) => files.map(() => ({ outcome: 'new', item: null, problem: null })),
      async upload(file) {
        die('before the upload', file.sha256);
        die('after the upload', file.sha256);
      },
      async create({ request, path: at, file }) {
        const { item: id } = plan.rows.find((row) => row.request === request);
        assert.ok(!items.has(id), 'made twice');
        items.set(id, { id, path: at, current: { sha256: file.sha256 } });
        die('after the create', file.sha256);
        return { item: items.get(id) };
      },
    };
  };
  const newPlan = () => makePlan(catalog(), { site: { codeRoot: folder }, source, root, library: null });

  before(async () => (folder = await mkdtemp(path.join(os.tmpdir(), 'foliwake-import-'))));
  after(() => rm(folder, { recursive: true, force: true }));
  beforeEach(async () => {
    await rm(folder, { recursive: true, force: true });
    root = path.join(folder, 'lessons');
    const table = {};
    for (const [name, text] of Object.entries(art)) {
      const [variant, ...key] = name.split('/');
      (table[key.join('/')] ??= {})[variant] = { drive: 'drive-file-0001', sha256: sha256(text), size: text.length };
      await mkdir(path.dirname(place(`_art/${name}`)), { recursive: true });
      await writeFile(place(`_art/${name}.png`), text);
    }
    await writeFile(place('art-manifest.json'), JSON.stringify({ schema: 'foliwake-art/1', art: table }));
    for (const [id, text] of Object.entries(PAGES)) await writeFile(place(`${id}.md`), text);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    plan = await newPlan();
    planFile = path.join(folder, 'plan.json');
    await writeFile(planFile, '{}');
  });

  const rewrite = (say = () => {}) => rewritePages(plan, source, planFile, say);

  test('the plan has a row for each picture a page means, by its country', () => {
    assert.deepEqual(plan.blocked, []);
    assert.deepEqual(
      plan.rows.map(({ to }) => to),
      ['ge/signs/stop', 'signs/stop', 'signs/yield'],
    );
    assert.deepEqual(
      plan.pages.map(({ source: file, names }) => [file, names]),
      [
        ['a.md', { 'signs/yield': 'signs/yield' }],
        ['b.md', { 'signs/stop': 'ge/signs/stop' }],
        ['c.md', { 'signs/stop': 'signs/stop', 'signs/yield': 'signs/yield' }],
      ],
    );
  });

  const BLOCKS = {
    "a country's picture is not there": [
      () => rm(place('_art/ge/signs/stop.png')),
      /signs\/stop \(ge\).*not in the folder/,
    ],
    'a picture has other bytes': [
      () => writeFile(place('_art/ge/signs/stop.png'), 'else'),
      /not those of its manifest/,
    ],
    'a key has no entry': [() => writeFile(place('d.md'), `${front('d')}![x](art:no/where)\n`), /no\/where has no/],
  };
  for (const [what, [spoil, message]] of Object.entries(BLOCKS)) {
    test(`the plan is blocked when ${what}`, async () => {
      await spoil();
      assert.match((await newPlan()).blocked.join('\n'), message);
    });
  }

  for (const when of ['before the upload', 'after the upload', 'after the create']) {
    test(`apply killed ${when} goes on, and makes nothing twice`, async () => {
      const killed = { when, sha256: plan.rows[1].sha256 };
      const server = catalog(killed);
      await assert.rejects(
        applyPlan(server, plan, () => {}),
        /killed/,
      );
      killed.when = null;
      assert.equal(await applyPlan(server, plan, () => {}), 3);
      assert.deepEqual([...server.items.keys()].sort(), plan.rows.map(({ item }) => item).sort());
      assert.equal(await applyPlan(server, plan, () => {}), 3);
    });
  }

  test('rewrite killed after a page goes on; the difference is the keys', async () => {
    await assert.rejects(
      rewrite(() => assert.fail('killed')),
      /killed/,
    );
    await writeFile(place('.b.md.new'), 'half');
    const said = [];
    await rewrite((line) => said.push(line));
    assert.deepEqual(said, ['[1/3] was rewritten a.md', '[2/3] rewritten b.md', '[3/3] rewritten c.md']);
    assert.equal(git('diff', '--numstat').trim(), ['a', 'b', 'c'].map((id) => `1\t1\tlessons/${id}.md`).join('\n'));
    assert.match(await readFile(place('b.md'), 'utf8'), /\(asset:ge\/signs\/stop\)/);
  });

  const REFUSED = {
    'a page changed': [() => writeFile(place('c.md'), `${PAGES.c}More.\n`), /c\.md is not as it was planned/],
    'the working copy has a change': [() => writeFile(place('plain.md'), 'x'), /has changes: lessons\/plain\.md/],
    'there is a new file': [() => writeFile(place('new.md'), 'x'), /has changes: lessons\/new\.md/],
    'the manifest changed': [() => writeFile(place('art-manifest.json'), '{}'), /manifests are not those/],
  };
  for (const [what, [spoil, message]] of Object.entries(REFUSED)) {
    test(`rewrite writes nothing when ${what}`, async () => {
      await spoil();
      await assert.rejects(rewrite(), message);
      assert.equal(await readFile(place('a.md'), 'utf8'), PAGES.a);
    });
  }
});

describe('a live page as the preview host serves it', () => {
  const picture = (letter) => `/media/${letter.repeat(64)}.png`;
  const cdnOf = (url) => `https://img.example.com/cdn-cgi/image/width=480,format=auto,quality=80,metadata=none${url}`;
  const img = (url, small) => `<img src="${url}" srcset="${small} 480w, ${small} 960w" alt="">`;
  const shell = {
    metadata_fields: ['title', 'description'],
    stylesheets: ['styles/a.css'],
    module_scripts: ['scripts/a.js'],
    chrome: {},
    head: { siteName: 'Site', image: 'images/share.png' },
  };
  const compose = ({ env, prefix = '', url = null, body = 'a', image = 'b', logo = 'c', small = (each) => each }) => {
    const media = (letter) => img(prefix + picture(letter), small(prefix + picture(letter)));
    const metadata = { title: 'T & t', description: 'D', lang: 'ka', components: [], image: picture(image) };
    return composeReleasePage({
      entry: { metadata },
      codeBase: `${prefix}/code/cd_1/`,
      shell,
      htmlContract: 2,
      body: Buffer.from(media(body)),
      env,
      canonicalUrl: url,
      assetPrefix: prefix,
      chrome: { header: media(logo), footer: null },
    });
  };
  const preview = compose({ env: 'preview' });
  const SITE = { liveUrl: 'https://example.com', cdn: null };
  const LIVE = {
    'with a public address': [{ url: 'https://example.com/p' }, SITE],
    'without one': [{}, { liveUrl: null, cdn: null }],
    'below an asset prefix': [{ url: 'https://example.com/p', prefix: '/news/_fw' }, SITE],
    'with an image CDN': [{ small: cdnOf }, { liveUrl: null, cdn: 'https://img.example.com' }],
  };
  for (const [what, [how, site]] of Object.entries(LIVE)) {
    test(`${what}: equal when the same is shown, and not with another picture in the page or the header`, () => {
      assert.equal(asPreview(compose({ env: 'live', ...how }), '/p', site), preview);
      assert.notEqual(asPreview(compose({ env: 'live', ...how, body: 'd' }), '/p', site), preview);
      assert.notEqual(asPreview(compose({ env: 'live', ...how, logo: 'd' }), '/p', site), preview);
    });
  }
  test('the address of another page is not taken out', () => {
    const live = compose({ env: 'live', url: 'https://example.com/other' });
    assert.notEqual(asPreview(live, '/p', SITE), preview);
  });
});

// Inline references (content-components.md §3.7): tables `references/<kind>.json` of site code,
// resolution by the page's set field, the HTML of both forms, diagnostics, references inside
// block fields, the sanitizer additions, table limits, the dev server and the code release.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { LOCAL_REFERENCE_ASSETS } from '../../dist/content/reference-resolve.js';
import { REFERENCE_LIMITS } from '../../dist/content/references.js';
import { SANITIZE_SCHEMA } from '../../dist/content/render.js';
import { readSiteCode } from '../../dist/content/site-code.js';
import { readCodeReferences } from '../../dist/publish/compilation-code.js';
import { buildCodeRelease } from '../../dist/publish/code.js';
import { isCodeInput } from '../../dist/publish/git.js';
import { HTML_CONTRACT, codeReleaseId } from '../../dist/publish/records.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { startDevServer } from '../../dist/server/server.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>';
const SIGN = {
  schema: 'foliwake-references/1',
  render: 'image',
  pattern: '^[0-9A-Z]+(?:\\.[0-9]+)*$',
  by: 'country',
  sets: {
    ge: {
      2.3: {
        image: 'sign/ge/2.3.svg',
        name: { ru: 'Пересадка в малый горшок', en: 'Repotting into a small pot' },
        width: 700,
        height: 700,
      },
      'H1.1': { image: 'sign/ge/H1.1.svg', name: { ru: 'Этикетка' } },
    },
    az: { '7.3.1': { image: 'sign/global/8.3.1.svg', name: { ru: 'Стороны света' } } },
  },
};
const LAW = {
  schema: 'foliwake-references/1',
  render: 'term',
  pattern: '^article_[0-9]+(?:_[0-9a-z]+)*$',
  by: 'country',
  sets: {
    ge: {
      article_29_10: { label: { ru: 'Ст. 29, п. 10' }, title: { ru: 'Полив' } },
      article_1: { label: { ru: 'Ст. 1' }, href: '/law#article-1' },
    },
  },
};
const BASE_FILES = {
  'references/sign.json': JSON.stringify(SIGN),
  'references/law.json': JSON.stringify(LAW),
  'references/sign/ge/2.3.svg': SVG,
  'references/sign/ge/H1.1.svg': SVG,
  'references/sign/global/8.3.1.svg': SVG,
};
const NOTE = {
  label: { ru: 'Заметка' },
  fields: [
    { name: 'title', type: 'heading', level: 3 },
    { name: 'items', type: 'list' },
  ],
};

async function tmp() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-references-'));
  dirs.push(dir);
  return dir;
}

async function writeAll(dir, files) {
  for (const [file, text] of Object.entries(files).filter(([, value]) => value !== undefined)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
}

/** One page `p.md` with `front` lines and `body`, compiled with the working folder's tables (as `page check`). */
async function render(body, { front = 'lang: ru\ncountry: ge\n', files = BASE_FILES, siteBlocks } = {}) {
  const dir = await tmp();
  await writeAll(dir, { ...files, 'content/p.md': `---\nid: p\npath: /p\ntitle: P\n${front}---\n${body}\n` });
  const code = await readSiteCode(dir);
  assert.deepEqual(code.issues, []);
  const built = await buildSite({
    cwd: dir,
    references: { tables: code.references, assets: LOCAL_REFERENCE_ASSETS },
    ...(siteBlocks ? { siteBlocks } : {}),
  });
  return built.pages[0];
}

/** A regular expression that matches `text` literally. */
const literal = (text) => new RegExp(text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));

const codes = (page) => page.diagnostics.map((d) => `${d.code}@${d.line - 7}:${d.column} ${d.severity}`);

describe('resolution and HTML', () => {
  test('`kind:value` and [text](kind:value) render as <img>, <span> and <a> byte for byte', async () => {
    const page = await render(
      '# T\n\nA `sign:2.3`, [Метка «Не переливать»](sign:2.3), ' +
        '[Зелёный и жёлтый](law:article_29_10) and `law:article_1`.',
    );
    assert.deepEqual(page.diagnostics, []);
    assert.equal(
      page.body,
      '<h1>T</h1>\n<p>A <img class="ref ref-sign" data-ref="sign:2.3" src="/references/sign/ge/2.3.svg" ' +
        'alt="Пересадка в малый горшок" title="2.3" width="700" height="700" fetchpriority="high">, ' +
        '<img class="ref ref-sign" data-ref="sign:2.3" src="/references/sign/ge/2.3.svg" ' +
        'alt="Метка «Не переливать»" title="2.3" width="700" height="700" loading="lazy" decoding="async">, ' +
        '<span class="ref ref-law" data-ref="law:article_29_10" title="Полив">Зелёный и жёлтый</span> and ' +
        '<a class="ref ref-law" data-ref="law:article_1" href="/law#article-1">Ст. 1</a>.</p>',
    );
    assert.deepEqual(page.references, {
      tables: { law: page.references.tables.law, sign: page.references.tables.sign },
      images: ['references/sign/ge/2.3.svg'],
    });
    assert.match(page.references.tables.sign, /^[0-9a-f]{64}$/);
  });

  test('a term written as a link needs a name where it leads somewhere', async () => {
    for (const unnamed of ['[](law:article_1)', '[ ](law:article_1)', '[**&nbsp;**](law:article_1)']) {
      const page = await render(`# T\n\nSee ${unnamed}.`);
      assert.deepEqual(codes(page), ['CONTENT_LINK_UNNAMED@3:5 warning'], unnamed);
      assert.match(page.diagnostics[0].fix, /`law:article_1`/, 'the form that shows the name of the entry');
      assert.match(page.body, /<a class="ref ref-law" data-ref="law:article_1" href="\/law#article-1">/);
    }
    const { pack } = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { note: NOTE } }));
    const inBlock = { front: 'lang: ru\ncountry: ge\nauthoring: blocks-v2\n', siteBlocks: { pack } };
    const block = await render('# T\n\n:::note\n\n### Title\n\n- See [](law:article_1)\n\n:::', inBlock);
    assert.deepEqual(
      block.diagnostics.map((d) => [d.code, d.severity]),
      [['CONTENT_LINK_UNNAMED', 'warning']],
    );
    for (const fine of ['[Article 1](law:article_1)', '`law:article_1`', '[](law:article_29_10)']) {
      assert.deepEqual(codes(await render(`# T\n\nSee ${fine}.`)), [], fine);
    }
  });

  const setTest = 'the set follows the page field: the same value in another set is unknown; the name follows `lang`';
  test(setTest, async () => {
    const az = await render('# T\n\n`sign:7.3.1` `sign:2.3`', { front: 'lang: en\ncountry: az\n' });
    assert.match(
      az.body,
      literal(
        '<img class="ref ref-sign" data-ref="sign:7.3.1" src="/references/sign/global/8.3.1.svg" ' +
          'alt="Стороны света" title="7.3.1"',
      ),
    );
    assert.match(az.body, /<code class="ref-unknown" data-ref="sign:2.3">sign:2.3<\/code>/);
    assert.deepEqual(codes(az), ['REFERENCE_UNKNOWN@3:14 warning']);
    const en = await render('# T\n\n`sign:2.3`', { front: 'lang: en\ncountry: ge\n' });
    assert.match(en.body, /alt="Repotting into a small pot"/);
  });

  test('an unknown value stays code, marked, with a suggestion; an invalid one stays plain code', async () => {
    const page = await render('# T\n\n`sign:2.33` and `sign:2,3`.');
    assert.equal(
      page.body,
      '<h1>T</h1>\n<p><code class="ref-unknown" data-ref="sign:2.33">sign:2.33</code> and <code>sign:2,3</code>.</p>',
    );
    assert.deepEqual(codes(page), ['REFERENCE_UNKNOWN@3:1 warning', 'REFERENCE_VALUE_INVALID@3:17 warning']);
    const [unknown, invalid] = page.diagnostics;
    assert.equal(unknown.message, '`sign:2.33` is not in the "ge" set of references/sign.json.');
    assert.match(unknown.fix, /^Did you mean "2.3"\? .*write `sign: 2.33` with a space\.$/);
    assert.match(invalid.message, /`sign:2,3` does not match the value rule of references\/sign\.json/);
    assert.match(invalid.fix, /write `sign: 2,3`/);
  });

  test('literal escape: a space after the colon, a code block and an undeclared kind are untouched', async () => {
    const page = await render('# T\n\n`sign: 2.3` `foo:bar` `https:x`\n\n```\nsign:2.3\n```');
    assert.deepEqual(page.diagnostics, []);
    assert.equal(
      page.body,
      '<h1>T</h1>\n<p><code>sign: 2.3</code> <code>foo:bar</code> <code>https:x</code></p>\n' +
        '<pre><code>sign:2.3\n</code></pre>',
    );
    assert.equal('references' in page, false);
  });

  test('a term with href inside a link becomes a <span>; an unknown link form keeps its text', async () => {
    const page = await render('# T\n\n[see `law:article_1`](/p) and [Old](law:article_99).');
    assert.equal(
      page.body,
      '<h1>T</h1>\n<p><a href="/p">see <span class="ref ref-law" data-ref="law:article_1">Ст. 1</span></a> and ' +
        '<span class="ref-unknown" data-ref="law:article_99">Old</span>.</p>',
    );
    assert.deepEqual(codes(page), ['REFERENCE_UNKNOWN@3:31 warning']);
  });

  test('references in headings and tables; reference-style link definitions', async () => {
    const page = await render(
      '# Метка `sign:2.3`\n\n| Метка | Статья |\n| --- | --- |\n| `sign:H1.1` | [ст.][a] |\n\n[a]: law:article_29_10',
    );
    assert.deepEqual(page.diagnostics, []);
    assert.match(page.body, /^<h1>Метка <img class="ref ref-sign" data-ref="sign:2.3"/);
    assert.match(
      page.body,
      literal(
        '<td><img class="ref ref-sign" data-ref="sign:H1.1" src="/references/sign/ge/H1.1.svg" ' +
          'alt="Этикетка" title="H1.1" loading="lazy" decoding="async"></td>',
      ),
    );
    assert.match(
      page.body,
      /<td><span class="ref ref-law" data-ref="law:article_29_10" title="Полив">ст.<\/span><\/td>/,
    );
  });

  test('no set field is an error once per kind; an unknown set is an error', async () => {
    const missing = await render('# T\n\n`sign:2.3` `sign:2.3` [x](law:article_1)', { front: '' });
    // One per kind (sign at the first use, law at its link), plus the link's scheme, which is no
    // allowed link scheme without a set.
    assert.deepEqual(
      missing.diagnostics.map((d) => `${d.code}@${d.line}:${d.column} ${d.severity}`),
      ['REFERENCE_SET_MISSING@8:1 error', 'CONTENT_URL_SCHEME@8:23 error', 'REFERENCE_SET_MISSING@8:23 error'],
    );
    const [sign] = missing.diagnostics;
    assert.equal(
      sign.message,
      'The page uses sign references but has no "country" field (references/sign.json selects the set by it).',
    );
    assert.equal(
      sign.fix,
      'Add `country: az` to the front matter, or set "metadata.country" in the source\'s mapping rule.',
    );
    assert.equal(missing.body, null);
    const unknown = await render('# T\n\n`sign:2.3`', { front: 'country: xx\n' });
    assert.deepEqual(
      unknown.diagnostics.map((d) => [d.code, d.severity, d.message]),
      [['REFERENCE_SET_UNKNOWN', 'error', '"country: xx" matches no set of references/sign.json (sets: az, ge).']],
    );
  });

  test('inside a blocks-v2 list field (pairs-like items) the item holds the same <img>', async () => {
    const pack = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { note: NOTE } })).pack;
    const page = await render(
      '# T\n\n:::note\n\n### Метки `sign:2.3`\n\n- `sign:2.3` пересадите\n- `sign:H1.1`\n- [Ст.](law:article_1)\n\n:::',
      { front: 'lang: ru\ncountry: ge\nauthoring: blocks-v2\n', siteBlocks: { pack } },
    );
    assert.deepEqual(page.diagnostics, []);
    assert.match(page.body, /<h3 data-field="title">Метки <img class="ref ref-sign" data-ref="sign:2.3"[^>]*><\/h3>/);
    assert.match(
      page.body,
      literal(
        '<li data-item><img class="ref ref-sign" data-ref="sign:2.3" src="/references/sign/ge/2.3.svg" ' +
          'alt="Пересадка в малый горшок" title="2.3" width="700" height="700" ' +
          'loading="lazy" decoding="async"> пересадите</li>',
      ),
    );
    assert.match(page.body, /<li data-item><img class="ref ref-sign" data-ref="sign:H1.1"[^>]*><\/li>/);
    assert.match(
      page.body,
      /<li data-item><a class="ref ref-law" data-ref="law:article_1" href="\/law#article-1">Ст.<\/a><\/li>/,
    );
  });

  test('a site without references/ renders exactly as before, references option or not', async () => {
    const body = '# T\n\n`sign:2.3` [x](/p)';
    const withOption = await render(body, { files: {} });
    const dir = await tmp();
    await writeAll(dir, { 'content/p.md': `---\nid: p\npath: /p\ntitle: P\nlang: ru\ncountry: ge\n---\n${body}\n` });
    const without = (await buildSite({ cwd: dir })).pages[0];
    assert.equal(withOption.body, '<h1>T</h1>\n<p><code>sign:2.3</code> <a href="/p">x</a></p>');
    assert.equal(without.body, withOption.body);
    assert.deepEqual(Object.keys(withOption), Object.keys(without));
  });

  const schemaTest =
    'the legacy sanitizer schema is unchanged; the site schema allows only the reference classes of the page';
  test(schemaTest, async () => {
    assert.equal(JSON.stringify(SANITIZE_SCHEMA.attributes.img).includes('dataRef'), false);
    assert.equal(JSON.stringify(SANITIZE_SCHEMA.attributes.code).includes('ref-unknown'), false);
    // Rendered through the site schema without a change (renderBody throws when the sanitizer changes anything).
    const page = await render('# T\n\n`sign:2.3`', { front: 'lang: ru\ncountry: ge\nauthoring: blocks-v3\n' });
    assert.deepEqual(page.diagnostics, []);
    assert.match(page.body, /<img class="ref ref-sign" data-ref="sign:2.3"/);
  });
});

describe('tables and their limits', () => {
  async function issuesOf(files) {
    const dir = await tmp();
    await writeAll(dir, files);
    const code = await readSiteCode(dir);
    return { code, issues: code.issues.map((i) => `${i.code} ${i.file}${i.pointer}: ${i.message}`) };
  }
  const table = (over) => JSON.stringify({ ...SIGN, ...over });

  test('a valid table is read; one file declares one kind, nothing else does', async () => {
    const { code, issues } = await issuesOf(BASE_FILES);
    assert.deepEqual(issues, []);
    assert.deepEqual([...code.references.keys()], ['law', 'sign']);
    assert.equal(code.references.get('sign').by, 'country');
    assert.equal((await issuesOf({})).code.references, null);
  });

  test('format problems are REFERENCES_TABLE_INVALID with the file and a JSON pointer', async () => {
    const cases = [
      [table({ schema: 'x' }), /\/schema: "schema" must be "foliwake-references\/1"/],
      [table({ render: 'html' }), /\/render: "render" must be "image" or "term"/],
      [table({ pattern: '(' }), /\/pattern: "pattern" is not a valid regular expression/],
      [
        table({ pattern: `^${'a'.repeat(REFERENCE_LIMITS.patternLength)}$` }),
        /\/pattern: "pattern" must be a regular expression of 1–256/,
      ],
      [table({ by: 'Country' }), /\/by: "by" must name a page field/],
      [table({ extra: 1 }), /\/extra: Unknown key "extra"/],
      [table({ sets: { GE: {} } }), /\/sets\/GE: Invalid set name "GE"/],
      [table({ by: undefined, sets: { ge: {} } }), /\/sets\/ge: A table without "by" has one set, "\*"/],
      [
        table({ sets: { ge: { 'a b': { image: 'sign/ge/2.3.svg' } } } }),
        /\/sets\/ge\/a b: The value "a b" does not match "pattern"/,
      ],
      [
        table({ sets: { ge: { 2: { image: '../x.svg' } } } }),
        /\/sets\/ge\/2\/image: "image" must be a path inside references\//,
      ],
      [
        table({ sets: { ge: { 2: { image: 'sign/ge/2.3.svg', width: 0 } } } }),
        /\/sets\/ge\/2\/width: "width" must be a whole number/,
      ],
      [
        table({ sets: { ge: { 2: { image: 'sign/ge/2.3.svg', name: { ru: 'x'.repeat(201) } } } } }),
        /\/sets\/ge\/2\/name: "name" must be an object of texts by language/,
      ],
      [
        table({ sets: { ge: { 2: { image: 'sign/ge/2.3.svg', href: '/x' } } } }),
        /\/sets\/ge\/2\/href: Unknown key "href" for a "image" table/,
      ],
      ['{', /Not valid JSON/],
    ];
    for (const [text, expected] of cases) {
      const { code, issues } = await issuesOf({ ...BASE_FILES, 'references/sign.json': text });
      assert.ok(
        issues.some(
          (issue) => issue.startsWith('REFERENCES_TABLE_INVALID references/sign.json') && expected.test(issue),
        ),
        `${text}: ${issues.join('\n')}`,
      );
      assert.equal(code.references.has('sign'), false, 'an invalid table is not used');
    }
    const term = await issuesOf({
      'references/law.json': JSON.stringify({ ...LAW, sets: { ge: { article_1: { href: 'javascript:alert(1)' } } } }),
    });
    assert.match(term.issues.join('\n'), /\/sets\/ge\/article_1\/href: "href" must be a root path/);
  });

  test('a missing image is REFERENCES_IMAGE_MISSING; an https: image needs no file', async () => {
    const { issues } = await issuesOf({
      ...BASE_FILES,
      'references/sign/ge/2.3.svg': undefined,
      'references/sign.json': table({
        sets: { ge: { 2: { image: 'sign/ge/none.svg' }, 3: { image: 'https://media.example/3.png' } } },
      }),
    });
    assert.deepEqual(
      issues.filter((i) => i.includes('sign.json')),
      [
        'REFERENCES_IMAGE_MISSING references/sign.json/sets/ge/2/image: ' +
          'references/sign/ge/none.svg is not a file of the site code.',
      ],
    );
  });

  test('limits: kinds, file size, entries per set; kind names; a link scheme is no kind', async () => {
    const many = Object.fromEntries(
      Array.from({ length: REFERENCE_LIMITS.kinds + 1 }, (_, i) => [`references/k${i}.json`, JSON.stringify(LAW)]),
    );
    assert.match((await issuesOf(many)).issues.join('\n'), /declares 11 reference kinds; at most 10/);
    const big = JSON.stringify({ ...LAW, sets: { ge: { article_1: { label: { ru: 'x' } } } }, pad: undefined }).replace(
      '}}}}',
      `}}}, "x": "${'y'.repeat(REFERENCE_LIMITS.fileBytes)}"}`,
    );
    assert.match(
      (await issuesOf({ 'references/law.json': big })).issues.join('\n'),
      /bytes; a reference table may have at most 1048576/,
    );
    const entries = Object.fromEntries(
      Array.from({ length: REFERENCE_LIMITS.entriesPerSet + 1 }, (_, i) => [`article_${i}`, { label: { ru: 'x' } }]),
    );
    assert.match(
      (await issuesOf({ 'references/law.json': JSON.stringify({ ...LAW, sets: { ge: entries } }) })).issues.join('\n'),
      /The set has 5001 entries; at most 5000/,
    );
    assert.match(
      (await issuesOf({ 'references/Sign.json': JSON.stringify(LAW) })).issues.join('\n'),
      /Invalid reference kind "Sign"/,
    );
    assert.match(
      (await issuesOf({ 'references/https.json': JSON.stringify(LAW) })).issues.join('\n'),
      /"https" is a link scheme/,
    );
  });

  test('a declared kind with an empty set: every use is REFERENCE_UNKNOWN', async () => {
    const page = await render('# T\n\n`sign:2.3`', { files: { 'references/sign.json': table({ sets: { ge: {} } }) } });
    assert.deepEqual(codes(page), ['REFERENCE_UNKNOWN@3:1 warning']);
  });
});

describe('site code: capture, release and dev server', () => {
  test('references/ is a code root; /references is a reserved page path', async () => {
    assert.equal(isCodeInput('references/sign.json'), true);
    assert.equal(isCodeInput('references/sign/ge/2.3.svg'), true);
    assert.equal(isCodeInput('references/README.md'), false);
    const page = await render('# T', { front: 'country: ge\n' });
    assert.deepEqual(page.diagnostics, []);
    const dir = await tmp();
    await writeAll(dir, { 'content/r.md': '---\nid: r\npath: /references/x\ntitle: R\n---\n# R\n' });
    assert.ok((await buildSite({ cwd: dir })).pages[0].diagnostics.some((d) => d.code === 'CONTENT_PATH_RESERVED'));
  });

  test('an invalid table refuses the code release; a valid one is released and read back for compiling', async () => {
    const inputs = (files) =>
      new Map(
        Object.entries({
          'scripts/components.js': '// loader\n',
          'styles/styles.css': '/* s */\n',
          'components/note/note.json': JSON.stringify(NOTE),
          ...files,
        })
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [k, Buffer.from(v)]),
      );
    const refused = await buildCodeRelease({
      inputs: inputs({ ...BASE_FILES, 'references/sign/ge/2.3.svg': undefined }),
      htmlContract: HTML_CONTRACT,
    });
    assert.match(
      (refused.problems ?? []).join('\n'),
      /REFERENCES_IMAGE_MISSING references\/sign\.json\/sets\/ge\/2\.3\/image/,
    );
    const build = await buildCodeRelease({ inputs: inputs(BASE_FILES), htmlContract: HTML_CONTRACT });
    assert.equal(build.problems, undefined, JSON.stringify(build.problems));
    assert.ok(build.record.files['references/sign.json'] && build.record.files['references/sign/ge/2.3.svg']);
    const store = createMemoryStore();
    const id = codeReleaseId(build.record);
    await store.putCreateOnly(`code-releases/${id}.json`, canonicalBytes(build.record), 'application/json');
    for (const [file, bytes] of build.files)
      await store.putCreateOnly(`code/${id}/${file}`, bytes, 'application/octet-stream');
    const references = await readCodeReferences(store, id, build.record);
    assert.deepEqual([...references.tables.keys()], ['law', 'sign']);
    const hex = build.record.files['references/sign/ge/2.3.svg'].slice('sha256:'.length);
    assert.equal(references.assets.url('references/sign/ge/2.3.svg'), `/media/${hex}.svg`);
  });

  test('dev serves /references/… from the working folder', async () => {
    const dir = await tmp();
    await writeAll(dir, {
      ...BASE_FILES,
      'content/index.md': '---\nid: home\npath: /\ntitle: Home\nlang: ru\ncountry: ge\n---\n# Home `sign:2.3`\n',
    });
    const server = await startDevServer({ cwd: dir, contentRoot: path.join(dir, 'content'), port: 0, log: () => {} });
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const svg = await fetch(`${origin}/references/sign/ge/2.3.svg`);
      assert.equal(svg.status, 200);
      assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
      assert.match(svg.headers.get('content-security-policy') ?? '', /sandbox/);
      assert.equal(await svg.text(), SVG);
      const home = await (await fetch(`${origin}/`)).text();
      assert.match(home, /<img class="ref ref-sign" data-ref="sign:2.3" src="\/references\/sign\/ge\/2.3.svg"/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

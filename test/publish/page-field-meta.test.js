// Page fields in <head> (site.yaml `head.fields`): the shell of a code release lists them (shell.json
// `page_fields`), and every page shell names each listed field the page has as
// `<meta name="foliwake:field:<name>" content="…">`: live and preview (composeReleasePage), the author's
// view (renderedView) and `foliwake dev` (renderPageShell). A renamed folder changes a mapped field.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { HTML_CONTRACT } from '@foliwake/release-formats/constants';
import { composeReleasePage, pageFieldMetaTags } from '@foliwake/release-formats/release-page';
import { parseSiteConfig } from '@foliwake/release-formats/site-config';
import { renderedView } from '../../dist/core/authors/page-html.js';
import { buildCodeRelease, shellRecord } from '../../dist/publish/code.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { renderPageShell } from '../../dist/server/html.js';
import { createDevServer } from '../../dist/server/server.js';
import { pageMapperOf } from '../../dist/sources/mappings.js';

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const LESSON_FIELDS = {
  topic_title: 'Уход за рассадой',
  number: '4.6',
  subtopics: ['hardening_off', 'pot_sizes'],
};
const HEAD_FIELDS = ['topic_title', 'number'];

/** The `foliwake:field:*` meta tags of an HTML document, in document order, as [name, content]. */
function fieldMetas(html) {
  return [...html.matchAll(/<meta name="foliwake:field:([a-z0-9_]+)" content="([^"]*)">/g)].map((m) => [m[1], m[2]]);
}

function entryWith(fields) {
  const metadata = {
    title: 'Размеры горшков',
    description: 'Где остановиться',
    components: [],
    ...(fields ? { fields } : {}),
  };
  return { page_id: 'p1', body: 'sha256:x', metadata, media: [], source_digest: 'sha256:y' };
}

function composed(entry, shell) {
  return composeReleasePage({
    entry,
    codeBase: '/code/cd_x/',
    shell,
    htmlContract: HTML_CONTRACT,
    body: Buffer.from('<h1>T</h1>'),
    env: 'live',
  });
}

test('site.yaml head.fields: page field names, in order; anything else refuses the file', () => {
  const parse = (text) => parseSiteConfig(Buffer.from(text));
  assert.deepEqual(parse('version: 1\nhead:\n  fields: [topic_title, number]\n').config.headFields, HEAD_FIELDS);
  assert.deepEqual(parse('version: 1\nhead: {}\n').config.headFields, []);
  assert.deepEqual(parse('version: 1\n').config.headFields, [], 'no key: none');
  for (const [text, expected] of [
    ['version: 1\nhead: [a]\n', /head must be a mapping/],
    ['version: 1\nhead:\n  fields: topic\n', /head.fields must be a list/],
    ['version: 1\nhead:\n  meta: [a]\n', /head: unknown key "meta"/],
    ['version: 1\nhead:\n  fields: [Topic]\n', /"Topic" is not a page field name/],
    ['version: 1\nhead:\n  fields: [sub-topic]\n', /"sub-topic" is not a page field name/],
    [`version: 1\nhead:\n  fields: [${'a'.repeat(33)}]\n`, /is not a page field name/],
    ['version: 1\nhead:\n  fields: [7]\n', /7 must be a page field name/],
    ['version: 1\nhead:\n  fields: [title]\n', /"title" is a front matter key/],
    ['version: 1\nhead:\n  fields: [template]\n', /"template" is a front matter key/],
    ['version: 1\nhead:\n  fields: [number, number]\n', /"number" is listed twice/],
    [
      `version: 1\nhead:\n  fields: [${Array.from({ length: 33 }, (_, i) => `f${i}`).join(', ')}]\n`,
      /lists 33 names; at most 32/,
    ],
  ]) {
    const { config, problems } = parse(text);
    assert.equal(config, undefined, text);
    assert.match(problems.join('\n'), expected, text);
  }
});

test('the meta tags: listed fields in list order, a list item by item, escaped; absent fields give none', () => {
  const fields = { ...LESSON_FIELDS, note: 'a "quoted" <b>&</b>' };
  assert.deepEqual(pageFieldMetaTags(fields, ['number', 'missing', 'subtopics', 'note']), [
    '<meta name="foliwake:field:number" content="4.6">',
    '<meta name="foliwake:field:subtopics" content="hardening_off">',
    '<meta name="foliwake:field:subtopics" content="pot_sizes">',
    '<meta name="foliwake:field:note" content="a &quot;quoted&quot; &lt;b&gt;&amp;&lt;/b&gt;">',
  ]);
  assert.deepEqual(pageFieldMetaTags(undefined, HEAD_FIELDS), [], 'a page without fields');
  assert.deepEqual(pageFieldMetaTags(LESSON_FIELDS, undefined), [], 'a shell without page_fields');
  assert.deepEqual(pageFieldMetaTags({ constructor: 'x' }, ['toString']), [], 'only own fields');
});

test('live and preview pages: after the description; a shell without page_fields composes as before', () => {
  const plain = shellRecord(HTML_CONTRACT);
  const withFields = shellRecord(HTML_CONTRACT, HEAD_FIELDS);
  assert.equal(Object.hasOwn(plain, 'page_fields'), false, 'no head.fields: shell.json keeps its bytes');
  assert.deepEqual(withFields.page_fields, HEAD_FIELDS);

  const html = composed(entryWith(LESSON_FIELDS), withFields);
  assert.deepEqual(fieldMetas(html), [
    ['topic_title', 'Уход за рассадой'],
    ['number', '4.6'],
  ]);
  assert.match(html, /<meta name="description" content="Где остановиться">\n<meta name="foliwake:field:topic_title"/);

  const before = composed(entryWith(LESSON_FIELDS), plain);
  assert.deepEqual(fieldMetas(before), []);
  assert.equal(
    composed(entryWith(null), withFields),
    composed(entryWith(null), plain),
    'a page without fields is unchanged',
  );
});

// Fixed outputs of `main` before head.fields (2026-11-25, engine 5db2be37): a shell without page_fields, and a
// page that has fields composed with it, must stay byte for byte the same.
const MAIN_SHELL_JSON =
  '{"html_contract":2,"lang":"en","metadata_fields":["title","description"],' +
  '"module_scripts":["scripts/components.js"],"schema":"page-shell/1","stylesheets":["styles/styles.css"]}';
const MAIN_PAGE = [
  '<!doctype html>',
  '<html lang="ru" data-env="live" data-html-contract="2">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<script type="importmap">{"imports":{"@foliwake/block-kit":"/code/cd_x/_foliwake/block-kit.js"}}</script>',
  '<title>T &quot;q&quot;</title>',
  '<meta name="description" content="D">',
  '<link rel="canonical" href="https://e.com/p">',
  '<link rel="alternate" hreflang="ru" href="https://e.com/p">',
  '<link rel="stylesheet" href="/code/cd_x/styles/styles.css">',
  '<script type="module" src="/code/cd_x/scripts/components.js"></script>',
  '</head>',
  '<body>',
  '<main>',
  '<h1>T</h1>',
  '</main>',
  '</body>',
  '</html>',
  '',
].join('\n');

test('without head.fields: shell.json and a composed page with fields are byte for byte as on main', () => {
  assert.equal(canonicalBytes(shellRecord(HTML_CONTRACT)).toString('utf8'), MAIN_SHELL_JSON);
  const metadata = { title: 'T "q"', description: 'D', components: [], lang: 'ru', fields: LESSON_FIELDS };
  const entry = { page_id: 'p1', body: 'sha256:x', metadata, media: [], source_digest: 'sha256:y' };
  const html = composeReleasePage({
    entry,
    codeBase: '/code/cd_x/',
    shell: shellRecord(HTML_CONTRACT),
    htmlContract: 2,
    body: Buffer.from('<h1>T</h1>'),
    env: 'live',
    canonicalUrl: 'https://e.com/p',
  });
  assert.equal(html, MAIN_PAGE);
});

test('code release: head.fields goes into shell.json; without it shell.json is as before', async () => {
  const base = [
    ['scripts/components.js', Buffer.from('')],
    ['styles/styles.css', Buffer.from('')],
    ['components/note/note.json', Buffer.from(JSON.stringify({ fields: [{ name: 'text', type: 'text' }] }))],
  ];
  const site = ['site.yaml', Buffer.from('version: 1\nhead:\n  fields: [topic_title, number]\n')];
  const listed = await buildCodeRelease({ inputs: new Map([...base, site]), htmlContract: HTML_CONTRACT });
  assert.equal(listed.problems, undefined, JSON.stringify(listed.problems));
  assert.deepEqual(JSON.parse(listed.files.get('shell.json')).page_fields, HEAD_FIELDS);

  const without = await buildCodeRelease({ inputs: new Map(base), htmlContract: HTML_CONTRACT });
  assert.equal(without.problems, undefined, JSON.stringify(without.problems));
  assert.equal(without.files.get('shell.json').toString('utf8'), MAIN_SHELL_JSON, 'the bytes of main');

  const bad = ['site.yaml', Buffer.from('version: 1\nhead:\n  fields: [Title]\n')];
  const refused = await buildCodeRelease({ inputs: new Map([...base, bad]), htmlContract: HTML_CONTRACT });
  assert.match(refused.problems.join('\n'), /SITE_CONFIG_INVALID site.yaml: .*"Title" is not a page field name/);
});

test("the author's view names the page's fields as the live code's shell lists them", () => {
  const artifact = {
    shell: shellRecord(HTML_CONTRACT, HEAD_FIELDS),
    record: { html_contract: HTML_CONTRACT },
    descriptor: null,
    templates: null,
  };
  const page = {
    title: 'Размеры горшков',
    description: null,
    components: [],
    body: '<h1>T</h1>',
    fields: LESSON_FIELDS,
  };
  const facts = {
    site: 's',
    document: 'd',
    pageId: 'p1',
    title: 'Размеры горшков',
    revision: 'version:1',
    code: 'cd_x',
    provisional: false,
    diagnostics: [],
  };
  const html = renderedView(page, { id: 'cd_x', artifact }, facts);
  assert.deepEqual(fieldMetas(html), [
    ['topic_title', 'Уход за рассадой'],
    ['number', '4.6'],
  ]);
});

test('foliwake dev: the local shell names the fields site.yaml lists', () => {
  const page = { title: 'T', description: null, body: '<h1>T</h1>', fields: LESSON_FIELDS };
  const html = renderPageShell({ page, htmlContract: HTML_CONTRACT, headFields: ['number'] });
  assert.deepEqual(fieldMetas(html), [['number', '4.6']]);
  assert.deepEqual(fieldMetas(renderPageShell({ page, htmlContract: HTML_CONTRACT })), [], 'no head.fields: none');
});

// The lesson-site rule: the topic title and the lesson number come from the folder names.
const RULE = {
  match: '{topic_order}. {topic_title} [{topic}]/{order}. {*} [{subtopic}]/lesson/{lang:ru|en}.md',
  path: '/lessons/ge/{topic}/{subtopic}/{lang}',
  metadata: { topic_title: '{topic_title}', number: '{topic_order}.{order}', lang: '{lang}' },
};

async function devSite() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-head-fields-'));
  dirs.push(cwd);
  await writeFile(path.join(cwd, 'site.yaml'), 'version: 1\nhead:\n  fields: [topic_title, number]\n');
  const lesson = path.join(
    cwd,
    'content',
    '4. Уход за рассадой [seedlings]',
    '6. Размеры горшков [hardening_off]',
    'lesson',
  );
  await mkdir(lesson, { recursive: true });
  await writeFile(path.join(lesson, 'ru.md'), '---\nid: pot-sizes\ntitle: Размеры горшков\n---\n\n# Размеры горшков\n');
  return cwd;
}

async function served(server, pathname) {
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
  return { status: response.status, html: await response.text() };
}

test('foliwake dev, path mapping: a renamed topic folder renames the field, the path stays', async () => {
  const cwd = await devSite();
  const mapper = pageMapperOf([{ prefix: '', source: 'content', rules: [RULE] }]);
  const server = createDevServer({ cwd, mapper, log: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const first = await served(server, '/lessons/ge/seedlings/hardening_off/ru');
    assert.equal(first.status, 200, first.html);
    assert.deepEqual(fieldMetas(first.html), [
      ['topic_title', 'Уход за рассадой'],
      ['number', '4.6'],
    ]);

    const content = path.join(cwd, 'content');
    await rename(path.join(content, '4. Уход за рассадой [seedlings]'), path.join(content, '5. Рассада [seedlings]'));
    const renamed = await served(server, '/lessons/ge/seedlings/hardening_off/ru');
    assert.equal(renamed.status, 200, renamed.html);
    assert.deepEqual(fieldMetas(renamed.html), [
      ['topic_title', 'Рассада'],
      ['number', '5.6'],
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

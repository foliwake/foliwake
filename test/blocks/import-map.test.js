// The module `foliwake` around the kit: the import map of composed pages (origin, history with its CSP hash,
// the local shell of `foliwake dev` and its block catalog), the block definition's `ui`, `events` and `index`
// (validation, not in the signature, `ui` in the descriptor), and the generated types for editors.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeReleasePage } from '@foliwake/release-formats/release-page';
import { importMapText } from '@foliwake/release-formats/import-map';
import { validateDescriptor } from '@foliwake/release-formats/descriptor';
import { renderPageShell } from '../../dist/server/html.js';
import { pageCsp } from '../../dist/history/headers.js';
import { parsePack } from '../../dist/content/pack.js';
import { blockTypes } from '../../dist/blocks/types.js';
import { startDevServer } from '../../dist/server/server.js';
import { STARTERS_ROOT } from 'create-foliwake/starters';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CD = `cd_${'ab'.repeat(32)}`;
const pack = (blocks) => parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks }));
const FIELDS = [{ name: 'title', type: 'heading', level: 3, min: 0 }, { name: 'text', type: 'text', max: null }];

/** The map's script, and that it comes before every stylesheet and module script of the head. */
function mapOf(html) {
  const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
  const match = /<script type="importmap">(.*?)<\/script>/.exec(head);
  assert.ok(match, 'the head has the import map');
  const at = head.indexOf(match[0]);
  for (const later of ['<link rel="stylesheet"', '<script type="module"']) if (head.includes(later)) assert.ok(at < head.indexOf(later), `the map comes before ${later}`);
  return { text: match[1], map: JSON.parse(match[1]) };
}

test('composeReleasePage: the import map of the release first in <head>; the history CSP allows exactly its hash', () => {
  const shell = { schema: 'page-shell/1', html_contract: 2, lang: 'en', stylesheets: ['styles/styles.css'], module_scripts: ['scripts/components.js'], metadata_fields: ['title'] };
  const entry = { page_id: 'p', body: 'sha256:x', media: [], metadata: { title: 'T', components: [] } };
  const html = composeReleasePage({ entry, codeBase: `/code/${CD}/`, shell, htmlContract: 2, body: Buffer.from('<p>x</p>'), env: 'live' });
  const { text, map } = mapOf(html);
  assert.deepEqual(map, { imports: { '@foliwake/block-kit': `/code/${CD}/_foliwake/block-kit.js` } });
  assert.equal(text, importMapText(`/code/${CD}/`));
  const csp = pageCsp(`/code/${CD}/`);
  assert.match(csp, new RegExp(`script-src 'self' 'sha256-${createHash('sha256').update(text).digest('base64').replace(/[+/]/g, '\\$&')}';`));
  assert.equal(importMapText('/x</script>/'), '{"imports":{"@foliwake/block-kit":"/x\\u003c/script>/_foliwake/block-kit.js"}}', '`<` cannot end the script');
});

test('renderPageShell (foliwake dev, --remote): the map of the local code root `/`', () => {
  const html = renderPageShell({ page: { title: 'T', description: null, body: '<p>x</p>' }, htmlContract: 2, componentCss: ['note'] });
  assert.deepEqual(mapOf(html).map, { imports: { '@foliwake/block-kit': '/_foliwake/block-kit.js' } });
});

test('foliwake dev: pages and the block catalog carry the map', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-import-map-'));
  let server;
  try {
    await cp(path.join(STARTERS_ROOT, 'shared/scripts'), path.join(dir, 'scripts'), { recursive: true });
    await cp(path.join(STARTERS_ROOT, 'shared/styles'), path.join(dir, 'styles'), { recursive: true });
    await cp(path.join(STARTERS_ROOT, 'minimal/components'), path.join(dir, 'components'), { recursive: true });
    await writeFile(path.join(dir, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
    await mkdir(path.join(dir, 'content'));
    await writeFile(path.join(dir, 'content', 'index.md'), '---\nid: home\npath: /\ntitle: Home\nlang: en\n---\n# Home\n');
    server = await startDevServer({ cwd: dir, contentRoot: path.join(dir, 'content'), port: 0, log: () => {} });
    const origin = `http://127.0.0.1:${server.address().port}`;
    for (const page of ['/', '/_dev/blocks/note', '/_foliwake/blocks/note']) {
      const response = await fetch(`${origin}${page}`);
      assert.equal(response.status, 200, page);
      assert.deepEqual(mapOf(await response.text()).map, { imports: { '@foliwake/block-kit': '/_foliwake/block-kit.js' } }, page);
    }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('ui, events and index: validated, never in the signature', () => {
  const plain = pack({ note: { fields: FIELDS } });
  const extras = { ui: { en: { more: 'More' }, 'pt-BR': { more: 'Mais' } }, events: { toggle: { detail: { hidden: 'boolean', tags: 'string[]' } }, done: {} }, index: ['title', 'text'] };
  const rich = pack({ note: { fields: FIELDS, ...extras } });
  assert.deepEqual(rich.issues, []);
  assert.equal(rich.pack.blocks.get('note').signature, plain.pack.blocks.get('note').signature, 'equal HTML, equal signature');
  assert.deepEqual(rich.pack.blocks.get('note').extras, { ui: extras.ui, events: { toggle: { detail: { hidden: 'boolean', tags: 'string[]' } }, done: { detail: {} } }, index: ['title', 'text'] });
  const bad = [
    [{ ui: { EN: { more: 'x' } } }, '/blocks/note/ui/EN'],
    [{ ui: { en: { More: 'x' } } }, '/blocks/note/ui/en'],
    [{ ui: { en: { more: '' } } }, '/blocks/note/ui/en'],
    [{ events: { ready: {} } }, '/blocks/note/events/ready'],
    [{ events: { Toggle: {} } }, '/blocks/note/events/Toggle'],
    [{ events: { toggle: { detail: { key: 'string' } } } }, '/blocks/note/events/toggle'],
    [{ events: { toggle: { detail: { hidden: 'bool' } } } }, '/blocks/note/events/toggle'],
    [{ events: { toggle: { other: {} } } }, '/blocks/note/events/toggle'],
    [{ index: ['nope'] }, '/blocks/note/index/0'],
    [{ index: ['text', 'text'] }, '/blocks/note/index/1'],
    [{ index: 'text' }, '/blocks/note/index'],
  ];
  for (const [extra, pointer] of bad) {
    const parsed = pack({ note: { fields: FIELDS, ...extra } });
    assert.equal(parsed.pack, null, JSON.stringify(extra));
    assert.deepEqual(parsed.issues.map((issue) => issue.pointer), [pointer], JSON.stringify(extra));
  }
});

test('the descriptor accepts a block\'s ui and refuses a malformed one', async () => {
  const check = (components) => validateDescriptor({ readText: async () => JSON.stringify({ htmlContract: 2, components }), hasFile: async () => true, htmlContract: 2, schemaNames: [] });
  assert.deepEqual(await check({ note: { css: true, js: true, ui: { en: { more: 'More' } } } }), []);
  for (const ui of [[], { en: 'More' }, { en: { more: '' } }, { en: { more: 1 } }]) {
    assert.deepEqual((await check({ note: { css: true, js: true, ui } })).map((d) => d.code), ['CODE_DESCRIPTOR_INVALID'], JSON.stringify(ui));
  }
});

test('the generated types: fields as the kit reads them, events with their detail, the keys of ui', () => {
  const { pack: parsed } = pack({
    quiz: {
      fields: [
        { name: 'question', type: 'heading', level: 3 },
        { name: 'options', type: 'choices', itemQuote: 'why' },
        { name: 'steps', type: 'list', min: 0 },
        { name: 'notes', type: 'text', min: 0, max: null },
        { name: 'picture', type: 'image', min: 0, max: 2 },
      ],
      ui: { en: { right: 'right', wrong: 'not right' }, ru: { right: 'верно' } },
      events: { answer: { detail: { selected: 'string[]', correct: 'boolean', meta: 'object' } }, complete: {} },
    },
  });
  const text = blockTypes(parsed.blocks.get('quiz'));
  assert.match(text, /^\/\/ Generated by foliwake from components\/quiz\/quiz\.json/);
  assert.match(text, /declare module '@foliwake\/block-kit' \{\n {2}interface FoliwakeBlocks \{\n {4}quiz: \{/);
  assert.match(text, / {6}question: string;/);
  assert.match(text, / {6}options: Array<\{ id: string; text: string; correct\?: boolean; "why"\?: string \}>;/);
  assert.match(text, / {6}steps\?: string\[\];/);
  assert.match(text, / {6}notes\?: string\[\];/);
  assert.match(text, / {6}picture\?: \{ src: string;[^\n]*\}\[\];/);
  assert.match(text, / {8}answer: \{ selected: string\[\]; correct: boolean; meta: Record<string, unknown> \};/);
  assert.match(text, / {8}complete: Record<string, never>;/);
  assert.match(text, /ui: "right" \| "wrong";/);
});

test('the starter blocks typecheck against the kit\'s declaration and their generated types (checkJs, jsconfig paths)', async () => {
  const ts = (await import('typescript')).default;
  const { readSiteCode } = await import('../../dist/content/site-code.js');
  const { writeBlockTypes } = await import('../../dist/blocks/types.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-kit-types-'));
  try {
    const notTests = (from) => !from.includes(`${path.sep}tests`);
    for (const layer of ['shared', 'minimal', 'examples', 'react']) {
      await cp(path.join(STARTERS_ROOT, layer), dir, { recursive: true, filter: notTests });
    }
    await mkdir(path.join(dir, 'scripts/vendor'), { recursive: true });
    // A stand-in for the vendored React (its own types are not checked here).
    const vendored = [
      'export function createElement() {',
      '  return null;',
      '}',
      'export function createRoot() {',
      '  return { render() {}, unmount() {} };',
      '}',
      '',
    ];
    await writeFile(path.join(dir, 'scripts/vendor/react.js'), vendored.join('\n'));
    const written = await writeBlockTypes(dir, (await readSiteCode(dir)).pack);
    assert.deepEqual(written.sort(), ['.foliwake/types/foliwake.d.ts', '.foliwake/types/blocks/note.d.ts', '.foliwake/types/blocks/poll.d.ts', '.foliwake/types/blocks/quiz.d.ts', '.foliwake/types/blocks/steps.d.ts'].sort());
    const config = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'jsconfig.json'), { checkJs: true }, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => assert.fail(String(d.messageText)) });
    const program = ts.createProgram({ rootNames: config.fileNames.filter((file) => /components\/|\.d\.ts$/.test(file)), options: config.options });
    const problems = ts.getPreEmitDiagnostics(program).filter((d) => d.file?.fileName.includes(`${path.sep}components${path.sep}`)).map((d) => `${d.file.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`);
    assert.deepEqual(problems, []);
    assert.ok(program.getSourceFiles().some((file) => file.fileName.endsWith('.foliwake/types/foliwake.d.ts')), '`foliwake` resolved through the jsconfig paths');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

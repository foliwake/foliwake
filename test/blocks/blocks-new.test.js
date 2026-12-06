// `foliwake blocks new` (src/blocks/scaffold.ts) and block-kit in code releases
// and `foliwake dev` (src/blocks/site-kit.ts).
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ScaffoldError, scaffoldBlock } from '../../dist/blocks/scaffold.js';
import { readSiteCode } from '../../dist/content/site-code.js';
import { buildSite } from '../../dist/content/index.js';
import { buildCodeRelease } from '../../dist/publish/code.js';
import { startDevServer } from '../../dist/server/server.js';
import { classifyRemoteRoute } from '../../dist/server/remote-dev.js';
import { STARTERS_ROOT, VENDOR_ROOT } from 'create-foliwake/starters';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KIT = await readFile(path.join(ROOT, 'site-kit/block-kit.js'));
const LIT = await readFile(path.join(ROOT, 'site-kit/lit-html.js'));

async function codeFolder() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-blocks-new-'));
  await cp(path.join(STARTERS_ROOT, 'shared/scripts'), path.join(dir, 'scripts'), { recursive: true });
  await cp(path.join(STARTERS_ROOT, 'shared/styles'), path.join(dir, 'styles'), { recursive: true });
  await writeFile(path.join(dir, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
  return dir;
}

async function filesOf(dir) {
  const out = new Map();
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const relative = path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (/^(components|scripts|styles)\//.test(relative) && !relative.endsWith('.md')) out.set(relative, await readFile(path.join(dir, relative)));
  }
  return out;
}

test('blocks new: html, js and react blocks pass the engine, the example renders, a code release carries the kit', async () => {
  const dir = await codeFolder();
  try {
    const html = await scaffoldBlock({ codeRoot: dir, name: 'callout', kind: 'html', withExample: true });
    assert.deepEqual(html.files, ['components/callout/callout.json', 'components/callout/callout.css', 'components/callout/callout.example.md']);
    assert.equal(html.schema, '.foliwake/schemas/block-1.schema.json');
    assert.equal(await readFile(path.join(dir, html.schema), 'utf8'), await readFile(path.join(ROOT, 'site-kit/block-1.schema.json'), 'utf8'));
    await scaffoldBlock({ codeRoot: dir, name: 'toggle-note', kind: 'js', withExample: false });
    await scaffoldBlock({ codeRoot: dir, name: 'rating', kind: 'react', withExample: true });
    const definition = JSON.parse(await readFile(path.join(dir, 'components/callout/callout.json'), 'utf8'));
    assert.equal(definition.$schema, '../../.foliwake/schemas/block-1.schema.json');
    assert.deepEqual(definition.label, { en: 'Callout' });
    const css = await readFile(path.join(dir, 'components/callout/callout.css'), 'utf8');
    assert.match(css, /@layer blocks \{\n {2}\[data-component="callout"\] \{/);
    for (const name of ['toggle-note', 'rating']) assert.match(await readFile(path.join(dir, `components/${name}/${name}.js`), 'utf8'), new RegExp(`from '@foliwake/block-kit';[\\s\\S]*export default defineBlock\\('${name}', `));
    assert.match(await readFile(path.join(dir, 'components/rating/rating.js'), 'utf8'), /import \{ reactView \} from '\.\.\/\.\.\/scripts\/react-view\.js';/);
    const view = await readFile(path.join(STARTERS_ROOT, 'react/scripts/react-view.js'), 'utf8');
    const added = await readFile(path.join(dir, 'scripts/react-view.js'), 'utf8');
    assert.equal(added, view, 'the first --react block adds the React view');
    const toggle = JSON.parse(await readFile(path.join(dir, 'components/toggle-note/toggle-note.json'), 'utf8'));
    assert.deepEqual([toggle.ui, toggle.events], [{ en: { hide: 'Hide', show: 'Show' } }, { toggle: { detail: { hidden: 'boolean', title: 'string' } } }]);

    const site = await readSiteCode(dir);
    assert.deepEqual(site.issues, []);
    assert.deepEqual([...site.pack.blocks.keys()].sort(), ['callout', 'rating', 'toggle-note']);
    assert.deepEqual(site.descriptor.components, { callout: { css: true, js: false }, rating: { css: true, js: true }, 'toggle-note': { css: true, js: true, ui: { en: { hide: 'Hide', show: 'Show' } } } });
    // The types for editors: the kit's declaration and one file per block.
    assert.deepEqual((await readdir(path.join(dir, '.foliwake/types'))).sort(), ['blocks', 'foliwake.d.ts']);
    assert.deepEqual((await readdir(path.join(dir, '.foliwake/types/blocks'))).sort(), ['callout.d.ts', 'rating.d.ts', 'toggle-note.d.ts']);
    assert.equal(await readFile(path.join(dir, '.foliwake/types/foliwake.d.ts'), 'utf8'), await readFile(path.join(ROOT, 'site-kit/block-kit.d.ts'), 'utf8'));

    // The example, written on a page, renders without problems.
    const example = await readFile(path.join(dir, 'components/callout/callout.example.md'), 'utf8');
    const content = await mkdtemp(path.join(os.tmpdir(), 'fw-blocks-new-content-'));
    try {
      // The marker lines of block examples (#120, website/guide/block-examples.md): `<!-- example: Title {#id} -->`.
      const MARKER = /^<!-- example: (.+?)(?: \{#([a-z0-9-]+)\})? -->$/;
      const cases = [];
      for (const line of example.split('\n')) {
        const marker = MARKER.exec(line);
        if (marker) cases.push({ title: marker[1], id: marker[2] ?? null, lines: [] });
        else cases.at(-1)?.lines.push(line);
      }
      assert.deepEqual(cases.map(({ title, id }) => ({ title, id })), [{ title: 'Text only', id: null }, { title: 'With a title', id: 'titled' }]);
      for (const [n, item] of cases.entries()) await writeFile(path.join(content, `e${n}.md`), `---\nid: e${n}\npath: /e${n}\ntitle: E\nlang: en\nauthoring: blocks-v3\n---\n# E\n\n${item.lines.join('\n')}\n`);
      const built = await buildSite({ cwd: content, contentRoot: content, siteBlocks: { pack: site.pack } });
      assert.deepEqual(built.pages.map((page) => page.diagnostics), [[], []]);
      assert.match(built.pages.find((page) => page.id === 'e1').body, /<div data-component="callout" class="callout">\n<h3 data-field="title">A title<\/h3>/);
    } finally {
      await rm(content, { recursive: true, force: true });
    }

    const build = await buildCodeRelease({ inputs: await filesOf(dir), htmlContract: 2 });
    assert.equal(build.problems, undefined, JSON.stringify(build.problems));
    assert.ok(build.files.get('_foliwake/block-kit.js').equals(KIT), 'the release holds the engine kit');
    assert.ok(build.files.get('_foliwake/lit-html.js').equals(LIT), 'and the lit-html it imports');
    assert.ok(build.record.files['_foliwake/block-kit.js']);
    assert.equal(Object.hasOwn(JSON.parse(build.files.get('blocks.json')).blocks.callout, '$schema'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('blocks new --react: the vendored React when the project has it (create --react), else only the host\'s', async () => {
  const dir = await codeFolder();
  try {
    await scaffoldBlock({ codeRoot: dir, name: 'plain', kind: 'react', withExample: false });
    const hostOnly = await readFile(path.join(dir, 'components/plain/plain.js'), 'utf8');
    assert.match(hostOnly, /const react = ctx\.host\?\.has\?\.\('react'\) \? ctx\.host\.react : null;\n {2}if \(!react\) return;/);
    assert.doesNotMatch(hostOnly, /import\(/);
    await mkdir(path.join(dir, 'scripts/vendor'), { recursive: true });
    await copyFile(path.join(VENDOR_ROOT, 'react.js'), path.join(dir, 'scripts/vendor/react.js'));
    await scaffoldBlock({ codeRoot: dir, name: 'rating', kind: 'react', withExample: true });
    const vendored = await readFile(path.join(dir, 'components/rating/rating.js'), 'utf8');
    assert.match(vendored, /export default defineBlock\('rating', async \(fields, ctx\) => \{\n {2}const react = ctx\.host\?\.has\?\.\('react'\) \? ctx\.host\.react : await import\('\.\.\/\.\.\/scripts\/vendor\/react\.js'\);/);
    const build = await buildCodeRelease({ inputs: await filesOf(dir), htmlContract: 2 });
    assert.equal(build.problems, undefined, JSON.stringify(build.problems));
    assert.ok(build.record.files['scripts/vendor/react.js']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('code release: always the engine kit (pages map `foliwake` to it); `_foliwake/` inputs are never taken from the site', async () => {
  const inputs = new Map([
    ['scripts/components.js', Buffer.from('')],
    ['styles/styles.css', Buffer.from('')],
    ['components/note/note.json', Buffer.from(JSON.stringify({ fields: [{ name: 'text', type: 'text' }] }))],
    ['_foliwake/block-kit.js', Buffer.from('export const fake = 1;')],
    ['_foliwake/mine.js', Buffer.from('export const mine = 1;')],
  ]);
  const build = await buildCodeRelease({ inputs, htmlContract: 2 });
  assert.equal(build.problems, undefined, JSON.stringify(build.problems));
  assert.ok(build.files.get('_foliwake/block-kit.js').equals(KIT));
  assert.deepEqual(Object.keys(build.record.files).filter((file) => file.startsWith('_foliwake/')).sort(), ['_foliwake/block-kit.js', '_foliwake/lit-html.js']);
});

test('code release: the bare `foliwake` is the only bare import; the block name is left to the loader (no static guess)', async () => {
  const base = [
    ['scripts/components.js', Buffer.from('')],
    ['styles/styles.css', Buffer.from('')],
    ['components/note/note.json', Buffer.from(JSON.stringify({ fields: [{ name: 'text', type: 'text' }] }))],
  ];
  const ok = await buildCodeRelease({ inputs: new Map([...base, ['components/note/note.js', Buffer.from("import { defineBlock } from '@foliwake/block-kit';\nexport default defineBlock('note', () => {});\n")]]), htmlContract: 2 });
  assert.equal(ok.problems, undefined, JSON.stringify(ok.problems));
  const bare = await buildCodeRelease({ inputs: new Map([...base, ['components/note/note.js', Buffer.from("import x from 'lodash';\nexport default function init() {}\n")]]), htmlContract: 2 });
  assert.match(bare.problems.join('\n'), /"lodash" is not relative/);
  const css = await buildCodeRelease({ inputs: new Map([...base, ['components/note/note.css', Buffer.from("@import '@foliwake/block-kit';\n")]]), htmlContract: 2 });
  assert.match(css.problems.join('\n'), /"@foliwake\/block-kit" is not relative/, 'only scripts may name the kit');
  // Without a JavaScript parser no scan of the source is certain (comments, strings continued with a
  // backslash, template literals), so the name is checked by the loader only, against the name the module
  // exports (block-kit.test.js, LOADER_BLOCK_NAME_MISMATCH). None of these refuses a release:
  const accepted = [
    "import { defineBlock } from '@foliwake/block-kit';\nexport default defineBlock('notes', () => {});\n",
    "import { defineBlock } from '@foliwake/block-kit';\nconst help = \"Example: \\\nexport default defineBlock('quiz', () => {})\";\nconst init = defineBlock('note', () => help);\nexport default init;\n",
    "import { defineBlock } from '@foliwake/block-kit';\n// example: defineBlock('quiz', …)\nexport default defineBlock('note', () => {});\n",
    "import { defineBlock } from '@foliwake/block-kit';\n/*\nexport default defineBlock('quiz', () => {});\n*/\nexport default defineBlock('note', () => {});\n",
    "import { defineBlock } from '@foliwake/block-kit';\nconst doc = `\nexport default defineBlock('quiz', () => {});\n`;\nexport default defineBlock('note', () => doc);\n",
    "import { defineBlock } from '@foliwake/block-kit';\nconst help = \"defineBlock('quiz', …)\";\nexport default defineBlock('note', () => help);\n",
    "import { defineBlock } from '@foliwake/block-kit';\nconst init = defineBlock('quiz', () => {});\nexport default init;\n",
    "/*\nexport default defineBlock('quiz', () => {});\n*/\nexport default function init() {}\n",
  ];
  for (const source of accepted) {
    const result = await buildCodeRelease({ inputs: new Map([...base, ['components/note/note.js', Buffer.from(source)]]), htmlContract: 2 });
    assert.equal(result.problems, undefined, `${source}: ${JSON.stringify(result.problems)}`);
  }
});

test('a block named `foliwake` gets its own declaration file; the kit\'s declaration stays the kit\'s', async () => {
  const dir = await codeFolder();
  try {
    const result = await scaffoldBlock({ codeRoot: dir, name: 'foliwake', kind: 'js', withExample: false });
    assert.ok(result.types.includes('.foliwake/types/blocks/foliwake.d.ts'), result.types.join(', '));
    assert.equal(await readFile(path.join(dir, '.foliwake/types/foliwake.d.ts'), 'utf8'), await readFile(path.join(ROOT, 'site-kit/block-kit.d.ts'), 'utf8'));
    assert.match(await readFile(path.join(dir, '.foliwake/types/blocks/foliwake.d.ts'), 'utf8'), /interface FoliwakeBlocks \{\n {4}foliwake: \{/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('blocks new refuses existing files, bad and reserved names, and writes nothing then', async () => {
  const dir = await codeFolder();
  try {
    await mkdir(path.join(dir, 'components/note'), { recursive: true });
    await writeFile(path.join(dir, 'components/note/note.js'), '// mine\n');
    await assert.rejects(scaffoldBlock({ codeRoot: dir, name: 'note', kind: 'html', withExample: false }), (error) => error instanceof ScaffoldError && /note\.js already exist/.test(error.message));
    assert.deepEqual(await readdir(path.join(dir, 'components/note')), ['note.js']);
    for (const name of ['Note', '1x', 'section-metadata', 'a'.repeat(33)]) await assert.rejects(scaffoldBlock({ codeRoot: dir, name, kind: 'html', withExample: false }), ScaffoldError, name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('foliwake dev serves the kit and the schema under /_foliwake/; --remote routes them to the engine too', async () => {
  const dir = await codeFolder();
  const server = await startDevServer({ cwd: dir, port: 0, log: () => {} });
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const kit = await fetch(`${origin}/_foliwake/block-kit.js`);
    assert.equal(kit.status, 200);
    assert.match(kit.headers.get('content-type'), /^text\/javascript/);
    assert.equal(kit.headers.get('cache-control'), 'no-store');
    assert.equal(await kit.text(), KIT.toString('utf8'));
    const schema = await fetch(`${origin}/_foliwake/block-1.schema.json`);
    assert.equal(schema.status, 200);
    assert.equal((await schema.json()).$id, 'urn:foliwake:block-definition:1');
    assert.equal((await fetch(`${origin}/_foliwake/other.js`)).status, 404);
    assert.equal((await fetch(`${origin}/_foliwake/block-kit.js`, { method: 'HEAD' })).status, 200);
    assert.equal(await (await fetch(`${origin}/_foliwake/lit-html.js`)).text(), LIT.toString('utf8'));
    assert.equal((await fetch(`${origin}/_foliwake/block-kit.d.ts`)).status, 404, 'the declaration is for editors only');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual(classifyRemoteRoute('/_foliwake/block-kit.js'), { kind: 'code', prefix: '_foliwake', rest: ['block-kit.js'] });
  assert.notEqual(classifyRemoteRoute('/_foliwake/other.js').kind, 'code');
});

test('the CLI: blocks new writes the files, blocks schema --print prints the schema', async () => {
  const dir = await codeFolder();
  try {
    const run = (...args) => promisify(execFile)(process.execPath, [path.join(ROOT, 'src/cli/foliwake.js'), ...args], { cwd: dir });
    const created = await run('blocks', 'new', 'tip', '--js', '--example');
    assert.match(created.stdout, /created components\/tip\/tip\.js/);
    await assert.rejects(run('blocks', 'new', 'tip'), /already exist/);
    const printed = await run('blocks', 'schema', '--print');
    assert.equal(printed.stdout, await readFile(path.join(ROOT, 'site-kit/block-1.schema.json'), 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

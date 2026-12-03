import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { digestBytes } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, git, live, makeWorkspace, open, readJson, setup, writes } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

after(cleanupAll);

test('init: code release from the pinned clean commit, empty content release, first site release, live gen 1', async () => {
  const { ws, store, publisher, init } = await setup();
  assert.equal(init.state, 'committed');
  assert.equal(init.generation, 1);
  const { ref, sr, cr } = await live(store);
  assert.equal(ref.schema, 'site-ref/1');
  assert.equal(ref.generation, 1);
  assert.equal(ref.channel, 'live');
  assert.equal(ref.operation, init.operationId);
  assert.equal(sr.parent, null);
  assert.equal(sr.operation.kind, 'code_release');
  assert.deepEqual(sr.operation.pages, []);
  // Captured from the pinned clean HEAD.
  assert.equal(sr.source_revision, `git:${git(ws, 'rev-parse', 'HEAD')}`);
  assert.equal(init.sourceRevision, sr.source_revision);
  assert.equal(init.codeRelease, sr.code_release);
  assert.deepEqual(cr, { schema: 'content-release/1', html_contract: 2, entries: {} });
  assert.match(sr.content_release, /^cr_[0-9a-f]{64}$/);
  assert.match(sr.code_release, /^cd_[0-9a-f]{64}$/);
  assert.match(ref.site_release, /^sr_[0-9a-f]{32}$/);

  const cd = await readJson(store, `code-releases/${sr.code_release}.json`);
  assert.equal(cd.shell, 'shell.json');
  assert.equal(cd.component_assets, 'components/components.json');
  for (const required of ['scripts/components.js', 'styles/styles.css', 'components/components.json', 'shell.json', 'components/accordion/accordion.js']) {
    assert.ok(cd.files[required], `code release lists ${required}`);
  }
  for (const [file, digest] of Object.entries(cd.files)) {
    const obj = await store.get(`code/${sr.code_release}/${file}`);
    assert.equal(obj.status, 'ok', file);
    assert.equal(digestBytes(obj.body), digest, file);
    // shell.json is generated; _foliwake/ holds the engine's block-kit and lit-html (site-kit/), never site files.
    const source = file === 'shell.json' ? null : file.startsWith('_foliwake/') ? path.join(ROOT, 'site-kit', file.slice('_foliwake/'.length)) : path.join(ws, file);
    if (source) assert.deepEqual(obj.body, await readFile(source));
  }
  const shell = await readJson(store, `code/${sr.code_release}/shell.json`);
  assert.equal(shell.lang, 'en');
  assert.equal(shell.html_contract, 2);

  const status = await publisher.status();
  assert.equal(status.live.generation, 1);
  assert.equal(status.operations.length, 1);
  assert.equal(status.operations[0].site_release, ref.site_release);
  assert.equal(status.operations[0].generation, 1);
  assert.equal(status.operations[0].rollback_to, null);
  publisher.close();
});

test('init refuses when refs/live.json exists (twice, and from a second publisher)', async () => {
  const { ws, store, publisher } = await setup();
  const before = writes(store).length;
  const again = await publisher.init({ requestedBy: 'test' });
  assert.equal(again.state, 'failed');
  assert.equal(again.code, 'PUBLISH_ALREADY_INITIALIZED');
  const other = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
  const third = await other.init({});
  assert.equal(third.code, 'PUBLISH_ALREADY_INITIALIZED');
  assert.equal(writes(store).length, before, 'no store writes');
  assert.equal((await live(store)).ref.generation, 1);
  other.close();
  publisher.close();
});

test('init rejects an invalid code release before any upload', async () => {
  const ws = await makeWorkspace();
  await rm(path.join(ws, 'styles', 'styles.css'));
  commitCode(ws, 'remove global css');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  const result = await publisher.init({});
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'CODE_RELEASE_INVALID');
  assert.match(result.message, /styles\/styles\.css/);
  assert.deepEqual(store.keys(), []);
  publisher.close();
});

test('init rejects bare and escaping imports', async () => {
  const ws = await makeWorkspace();
  await editFile(ws, 'components/accordion/accordion.js', (t) => `import x from 'lodash';\nimport y from '../../../outside.js';\n${t}`);
  commitCode(ws, 'bad imports');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  const result = await publisher.init({});
  assert.equal(result.code, 'CODE_RELEASE_INVALID');
  assert.match(result.message, /lodash/);
  assert.match(result.message, /escapes/);
  assert.deepEqual(store.keys(), []);
  publisher.close();
});

async function initWithDescriptor(text) {
  const ws = await makeWorkspace();
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(ws, 'components/components.json'), text);
  commitCode(ws, 'descriptor');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  const result = await publisher.init({});
  publisher.close();
  return { result, store };
}

test('init applies the full `check` descriptor rules to the captured release (refuses before upload)', async () => {
  const cases = [
    ['missing schema', '{"htmlContract":2,"components":{"hero":{"css":true,"js":false}}}', /CODE_SCHEMA_NOT_DECLARED.*accordion/],
    ['empty components', '{"htmlContract":2,"components":{}}', /CODE_SCHEMA_NOT_DECLARED.*hero/],
    ['malformed values', '{"htmlContract":2,"components":{"hero":{"css":"yes","js":false},"accordion":{"css":true,"js":true}}}', /exactly \{"css": boolean, "js": boolean\}/],
    ['extra key', '{"htmlContract":2,"components":{"hero":{"css":true,"js":false,"x":1},"accordion":{"css":true,"js":true}}}', /CODE_DESCRIPTOR_INVALID/],
    ['bad name', '{"htmlContract":2,"components":{"Hero":{"css":true,"js":false},"hero":{"css":true,"js":false},"accordion":{"css":true,"js":true}}}', /Invalid component name "Hero"/],
    ['null descriptor', 'null', /must be a JSON object/],
    ['null components', '{"htmlContract":2,"components":null}', /"components" must be an object/],
    ['wrong contract', '{"htmlContract":1,"components":{"hero":{"css":true,"js":false},"accordion":{"css":true,"js":true}}}', /htmlContract is 1/],
    ['declared file missing', '{"htmlContract":2,"components":{"hero":{"css":true,"js":true},"accordion":{"css":true,"js":true}}}', /CODE_ASSET_MISSING components\/hero\/hero\.js/],
    ['not JSON', '{oops', /Cannot read it as JSON/],
  ];
  for (const [label, text, pattern] of cases) {
    const { result, store } = await initWithDescriptor(text);
    assert.equal(result.state, 'failed', label);
    assert.equal(result.code, 'CODE_RELEASE_INVALID', label);
    assert.match(result.message, pattern, label);
    assert.ok(result.diagnostics.some((d) => d.severity === 'error'), `${label}: diagnostics returned`);
    assert.deepEqual(store.keys(), [], `${label}: nothing uploaded`);
  }
});

test('init: CODE_ASSET_UNDECLARED is a warning and does not block', async () => {
  const { result } = await initWithDescriptor('{"htmlContract":2,"components":{"hero":{"css":true,"js":false},"accordion":{"css":true,"js":false},"lesson":{"css":true,"js":true}}}');
  assert.equal(result.state, 'committed');
});

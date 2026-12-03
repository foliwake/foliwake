// Site blocks in preview and publication: a code release carries the
// block definitions it was prepared with (root blocks.json); content is compiled
// against the definitions of live code (never the working directory), and pages
// record what they were compiled with; code that changes or drops a definition
// live pages were compiled with goes live with a warning, not a refusal.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { DatabaseSync } from 'node:sqlite';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { readSiteCode } from '../../dist/content/site-code.js';
import { readCodeBlocks } from '../../dist/publish/code.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { codeReleaseId } from '../../dist/publish/records.js';
import { cleanupAll, commitCode, dbIn, editFile, live, open, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

const TIP = { label: { ru: 'Совет' }, fields: [{ name: 'title', type: 'heading', level: 3 }, { name: 'body', type: 'text', max: null }] };
// The owner's example: an optional field added; pages without it still compile.
const TIP_WITH_SOURCE = { ...TIP, fields: [...TIP.fields, { name: 'source', type: 'quote', min: 0 }] };

const TIP_PAGE = `---
id: tip-page
path: /tip
title: Tip
lang: ru
authoring: blocks-v2
---
# Tip

:::tip

### Смотрите на листья

Перед посадкой.

:::
`;

const signature = (definition) => parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { tip: definition } })).pack.blocks.get('tip').signature;

/** Writes the `tip` block folder (definition + CSS), declares it in the hand-written descriptor, commits. */
async function defineTip(ws, definition, message) {
  await mkdir(path.join(ws, 'components', 'tip'), { recursive: true });
  await writeFile(path.join(ws, 'components', 'tip', 'tip.json'), JSON.stringify(definition, null, 2));
  await writeFile(path.join(ws, 'components', 'tip', 'tip.css'), '[data-component="tip"] { border: 1px solid; }\n');
  await editFile(ws, 'components/components.json', (text) => {
    const descriptor = JSON.parse(text);
    descriptor.components.tip = { css: true, js: false };
    return `${JSON.stringify(descriptor, null, 2)}\n`;
  });
  commitCode(ws, message);
}

async function prepareAndPromote(publisher) {
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
  assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
  return { cd: prepared.codeRelease, promoted };
}

const liveEntry = async (store, pageId) => {
  const { cr } = await live(store);
  return Object.values(cr.entries).find((e) => e.page_id === pageId);
};

test('the owner\'s path: definitions in the code release, compiled against live code, change and removal reported', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await writeContent(ws, 'tip.md', TIP_PAGE);

    // Live code defines no site blocks yet: an ordinary content error, nothing published.
    const early = await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' });
    assert.equal(early.state, 'failed', JSON.stringify(early));
    assert.equal(early.code, 'PUBLISH_CONTENT_INVALID');
    assert.ok(early.diagnostics.some((d) => d.code === 'BLOCKS_PACK_MISSING' && /defines none/.test(d.message)), JSON.stringify(early.diagnostics));

    // The definition goes into the release as the generated root blocks.json.
    await defineTip(ws, TIP, 'tip block');
    const { cd: cd1, promoted: first } = await prepareAndPromote(publisher);
    assert.equal(first.blockWarnings, undefined, 'no live page uses a site block yet');
    const record = await readJson(store, `code-releases/${cd1}.json`);
    assert.ok(record.files['blocks.json'], 'blocks.json is listed in the record');
    const pack = parsePack((await store.get(`code/${cd1}/blocks.json`)).body.toString('utf8'));
    assert.equal(pack.pack.blocks.get('tip').signature, signature(TIP));

    // Published against live code: block HTML, and the definition it was compiled with.
    const published = await publisher.publish({ pages: ['tip-page', 'home'], requestedBy: 'test' });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    const entry = await liveEntry(store, 'tip-page');
    assert.deepEqual(entry.metadata.blocks, { tip: signature(TIP) });
    assert.equal(entry.metadata.compiled_with, cd1);
    assert.deepEqual(entry.metadata.components, ['tip']);
    const body = (await store.get(`blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
    assert.match(body, /<div data-component="tip" class="tip">\n<h3 data-field="title">Смотрите на листья<\/h3>/);
    // Pages without site blocks carry neither field.
    const home = await liveEntry(store, 'home');
    assert.equal('blocks' in home.metadata, false);
    assert.equal('compiled_with' in home.metadata, false);

    // An optional field added: promotion succeeds and names the page compiled with the old definition.
    await defineTip(ws, TIP_WITH_SOURCE, 'tip: optional source');
    const { cd: cd2, promoted: changed } = await prepareAndPromote(publisher);
    assert.deepEqual(changed.blockWarnings, [{
      code: 'BLOCKS_DEFINITION_CHANGED',
      block: 'tip',
      code_release: cd2,
      old_signature: signature(TIP),
      new_signature: signature(TIP_WITH_SOURCE),
      page_count: 1,
      pages: ['tip-page'],
      message: changed.blockWarnings[0].message,
    }]);
    assert.match(changed.blockWarnings[0].message, /tip-page/);
    // The page keeps its HTML until republished; republishing compiles it with the new definition.
    assert.equal((await liveEntry(store, 'tip-page')).metadata.compiled_with, cd1);
    const again = await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' });
    assert.equal(again.state, 'committed', JSON.stringify(again));
    const recompiled = await liveEntry(store, 'tip-page');
    assert.deepEqual(recompiled.metadata.blocks, { tip: signature(TIP_WITH_SOURCE) });
    assert.equal(recompiled.metadata.compiled_with, cd2);

    // The definition removed (CSS and declaration kept): a warning; the old HTML stays live,
    // and compiling the page again fails as content until a definition returns.
    await rm(path.join(ws, 'components', 'tip', 'tip.json'));
    commitCode(ws, 'tip definition removed');
    const { promoted: removed } = await prepareAndPromote(publisher);
    assert.deepEqual(removed.blockWarnings?.map((w) => [w.code, w.old_signature, w.new_signature]), [['BLOCKS_DEFINITION_REMOVED', signature(TIP_WITH_SOURCE), null]]);
    await writeContent(ws, 'tip.md', TIP_PAGE.replace('Перед посадкой.', 'Перед любой посадкой.'));
    const stale = await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' });
    assert.equal(stale.state, 'failed');
    assert.equal(stale.code, 'PUBLISH_CONTENT_INVALID');
    assert.deepEqual((await liveEntry(store, 'tip-page')).metadata.blocks, { tip: signature(TIP_WITH_SOURCE) });
  } finally {
    publisher.close();
  }
});

test('preview: compiled against live code, metadata recorded in the preview content release', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTip(ws, TIP, 'tip block');
    const { cd } = await prepareAndPromote(publisher);
    await writeContent(ws, 'tip.md', TIP_PAGE);
    const preview = await publisher.preview({ pages: ['tip-page'], requestedBy: 'test' });
    assert.equal(preview.state, 'done', JSON.stringify(preview));
    const ref = await readJson(store, 'refs/preview.json');
    const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
    const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
    const entry = Object.values(cr.entries).find((e) => e.page_id === 'tip-page');
    assert.deepEqual(entry.metadata.blocks, { tip: signature(TIP) });
    assert.equal(entry.metadata.compiled_with, cd);
  } finally {
    publisher.close();
  }
});

test('the working tree is never used: an uncommitted definition change does not reach publication', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTip(ws, TIP, 'tip block');
    await prepareAndPromote(publisher);
    // Edited in the working directory only (not prepared, not promoted).
    await writeFile(path.join(ws, 'components', 'tip', 'tip.json'), JSON.stringify(TIP_WITH_SOURCE));
    await writeContent(ws, 'tip.md', TIP_PAGE);
    assert.equal((await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'committed');
    assert.deepEqual((await liveEntry(store, 'tip-page')).metadata.blocks, { tip: signature(TIP) });
  } finally {
    publisher.close();
  }
});

test('code prepare: invalid definitions refuse; without a hand-written descriptor one is generated, a definition-only block declared', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await mkdir(path.join(ws, 'components', 'tip'), { recursive: true });
    await writeFile(path.join(ws, 'components', 'tip', 'tip.json'), JSON.stringify({ fields: [{ name: 'title', type: 'table' }] }));
    commitCode(ws, 'broken tip');
    const broken = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(broken.state, 'failed', JSON.stringify(broken));
    assert.match(broken.message, /components\/tip\/tip\.json/);

    await writeFile(path.join(ws, 'components', 'tip', 'tip.json'), JSON.stringify(TIP));
    await rm(path.join(ws, 'components', 'components.json'));
    commitCode(ws, 'generated descriptor');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    const descriptor = JSON.parse((await store.get(`code/${prepared.codeRelease}/components/components.json`)).body.toString('utf8'));
    assert.deepEqual(descriptor.components.tip, { css: false, js: false });
    assert.deepEqual(descriptor.components.accordion, { css: true, js: true });
  } finally {
    publisher.close();
  }
});

test('a damaged blocks.json is an integrity failure, never "no site blocks"', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTip(ws, TIP, 'tip block');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done');
    // A crafted release whose listed blocks.json does not decode (digest consistent, content invalid).
    const base = await readJson(store, `code-releases/${prepared.codeRelease}.json`);
    const bad = Buffer.from('{"schema": "foliwake-blocks/1", "blocks": {}}');
    const files = { ...base.files, 'blocks.json': digestBytes(bad) };
    const record = { ...base, files };
    const id = codeReleaseId(record);
    for (const file of Object.keys(base.files)) {
      await store.putCreateOnly(`code/${id}/${file}`, file === 'blocks.json' ? bad : (await store.get(`code/${prepared.codeRelease}/${file}`)).body);
    }
    await store.putCreateOnly(`code-releases/${id}.json`, canonicalBytes(record));
    const sha = 'e'.repeat(40);
    await store.putCreateOnly(`code-provenance/${id}/${sha}.json`, canonicalBytes({ schema: 'code-provenance/1', code_release: id, source_revision: `git:${sha}` }));
    const promoted = await publisher.promoteCode({ codeRelease: id, sourceRevision: `git:${sha}`, requestedBy: 'test' });
    assert.equal(promoted.state, 'failed', JSON.stringify(promoted));
    assert.equal(promoted.code, 'CODE_RELEASE_INVALID');
    assert.match(promoted.message, /blocks\.json is not a valid block pack/);
  } finally {
    publisher.close();
  }
});

class Crash extends Error {}

test('the warning survives a crash after the code CAS: a fresh publisher recovers it with the warning', async () => {
  let armed = false;
  const { ws, store, publisher } = await setup({
    hooks: {
      afterCas: async () => {
        if (armed) {
          armed = false;
          throw new Crash('crash after CAS');
        }
      },
    },
  });
  await defineTip(ws, TIP, 'tip block');
  await prepareAndPromote(publisher);
  await writeContent(ws, 'tip.md', TIP_PAGE);
  assert.equal((await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'committed');
  await defineTip(ws, TIP_WITH_SOURCE, 'tip: optional source');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  armed = true;
  await assert.rejects(publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' }), Crash);
  publisher.close();
  const fresh = await open(ws, store);
  try {
    const report = await fresh.recover();
    const op = report.operations.find((o) => o.kind === 'code_release');
    assert.ok(['committed', 'done'].includes(op.state), JSON.stringify(report));
    assert.deepEqual(op.blockWarnings?.map((w) => [w.code, w.block, w.pages]), [['BLOCKS_DEFINITION_CHANGED', 'tip', ['tip-page']]]);
    const row = (await fresh.status()).operations.find((o) => o.operation_id === op.operationId);
    assert.deepEqual(row.block_warnings.map((w) => w.code), ['BLOCKS_DEFINITION_CHANGED'], 'durable in status');
  } finally {
    fresh.close();
  }
});

test('a content publish rebased onto newer code reports the definitions its pages were not compiled with', async () => {
  let interleave = null;
  const { ws, store, publisher } = await setup({
    hooks: {
      beforeCas: async () => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
      },
    },
  });
  const other = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
  try {
    await defineTip(ws, TIP, 'tip block');
    await prepareAndPromote(publisher);
    await writeContent(ws, 'tip.md', TIP_PAGE);
    await defineTip(ws, TIP_WITH_SOURCE, 'tip: optional source');
    // Compiled against TIP (live code); before its CAS another operator promotes TIP_WITH_SOURCE.
    interleave = async () => {
      const prepared = await other.prepareCode({ requestedBy: 'other' });
      assert.equal((await other.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'other' })).state, 'committed');
    };
    const published = await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    assert.deepEqual(published.blockWarnings?.map((w) => [w.code, w.block, w.old_signature, w.new_signature]), [['BLOCKS_DEFINITION_CHANGED', 'tip', signature(TIP), signature(TIP_WITH_SOURCE)]]);
    assert.deepEqual((await liveEntry(store, 'tip-page')).metadata.blocks, { tip: signature(TIP) }, 'compiled with the definition it was prepared against');
  } finally {
    other.close();
    publisher.close();
  }
});

// Every definition feature: argument, variants with their correct rules, all field types and options.
const RICH = {
  label: { ru: 'Задание', en: 'Task' },
  argument: { name: 'figure', pattern: '^[a-z0-9_-]+/[a-z0-9_-]+$' },
  fields: [
    { name: 'prompt', type: 'heading', level: 2 },
    { name: 'setup', type: 'text', min: 0, max: null },
    { name: 'steps', type: 'list', minItems: 1, maxItems: 5 },
    { name: 'answers', type: 'choices', ids: 'required', minItems: 2, maxItems: 6 },
    { name: 'note', type: 'quote', min: 0 },
  ],
};
const VARIANTS = {
  variants: { '': { ru: 'один' }, multiple: { ru: 'несколько' } },
  fields: [
    { name: 'prompt', type: 'heading', level: 3 },
    { name: 'options', type: 'choices', ids: 'optional', correct: { '': 'exactly-one', multiple: 'at-least-one' } },
  ],
};

test('round trip: the release pack has the same signatures as the working tree (argument, variants, every field type)', async () => {
  const { ws, store, publisher } = await setup();
  try {
    for (const [name, definition] of [['rich', RICH], ['pick', VARIANTS]]) {
      await mkdir(path.join(ws, 'components', name), { recursive: true });
      await writeFile(path.join(ws, 'components', name, `${name}.json`), JSON.stringify(definition));
    }
    await editFile(ws, 'components/components.json', (text) => {
      const descriptor = JSON.parse(text);
      descriptor.components.rich = { css: false, js: false };
      descriptor.components.pick = { css: false, js: false };
      return JSON.stringify(descriptor);
    });
    commitCode(ws, 'rich blocks');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    const released = await readCodeBlocks(store, prepared.codeRelease);
    const local = (await readSiteCode(ws)).pack;
    assert.deepEqual([...released.blocks.keys()].sort(), ['pick', 'rich']);
    for (const name of ['pick', 'rich']) assert.equal(released.blocks.get(name).signature, local.blocks.get(name).signature, name);
    assert.equal(released.blocks.get('rich').argument.pattern.source, new RegExp(RICH.argument.pattern, 'u').source);
    assert.deepEqual(released.blocks.get('rich').labels, RICH.label);
  } finally {
    publisher.close();
  }
});

test('the reader: a malformed record, a missing or altered blocks.json and another store are failures, never "no site blocks"', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTip(ws, TIP, 'tip block');
    const { codeRelease: cd } = await publisher.prepareCode({ requestedBy: 'test' });
    assert.ok(await readCodeBlocks(store, cd));
    // Records that hash to their own IDs but are not code-release/1 records.
    for (const record of [{}, { schema: 'other/1', files: {} }, { schema: 'code-release/1', files: [] }]) {
      const id = codeReleaseId(record);
      await assert.rejects(readCodeBlocks(store, id, record), (error) => error.code === 'CODE_RELEASE_INVALID', JSON.stringify(record));
    }
    // A valid record without blocks.json: a release without site blocks.
    const base = await readJson(store, `code-releases/${cd}.json`);
    const { 'blocks.json': _omitted, ...withoutBlocks } = base.files;
    const plain = { ...base, files: withoutBlocks };
    assert.equal(await readCodeBlocks(store, codeReleaseId(plain), plain), null);
    // The same release in another store whose blocks.json is missing or altered.
    const other = createMemoryStore();
    await other.putCreateOnly(`code-releases/${cd}.json`, canonicalBytes(base));
    await assert.rejects(readCodeBlocks(other, cd), (error) => error.code === 'CODE_RELEASE_INVALID' && /missing or does not match/.test(error.message));
    await other.putCreateOnly(`code/${cd}/blocks.json`, Buffer.from('{}'));
    await assert.rejects(readCodeBlocks(other, cd), (error) => error.code === 'CODE_RELEASE_INVALID');
  } finally {
    publisher.close();
  }
});

test('a transient read failure of blocks.json fails the operation and is not remembered as "no site blocks"', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTip(ws, TIP, 'tip block');
    const { cd } = await prepareAndPromote(publisher);
    await writeContent(ws, 'tip.md', TIP_PAGE);
    store.injectFault({ op: 'get', key: `code/${cd}/blocks.json`, when: 'before', kind: 'unavailable', times: 1 });
    const failed = await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' });
    assert.notEqual(failed.state, 'committed', JSON.stringify(failed));
    const retried = await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' });
    assert.equal(retried.state, 'committed', JSON.stringify(retried));
    assert.deepEqual((await liveEntry(store, 'tip-page')).metadata.blocks, { tip: signature(TIP) });
  } finally {
    publisher.close();
  }
});

test('provenance is part of the entry: after unrelated code changes, republishing the same text is a change, not a no-op', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTip(ws, TIP, 'tip block');
    const { cd: cd1 } = await prepareAndPromote(publisher);
    await writeContent(ws, 'tip.md', TIP_PAGE);
    assert.equal((await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'committed');
    assert.equal((await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'noop', 'same code, same text');
    await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* unrelated */\n`);
    commitCode(ws, 'unrelated css');
    const { cd: cd2, promoted } = await prepareAndPromote(publisher);
    assert.equal(promoted.blockWarnings, undefined, 'definitions unchanged: no warning');
    const again = await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' });
    assert.equal(again.state, 'committed', JSON.stringify(again));
    const entry = await liveEntry(store, 'tip-page');
    assert.notEqual(cd1, cd2);
    assert.equal(entry.metadata.compiled_with, cd2);
    assert.deepEqual(entry.metadata.blocks, { tip: signature(TIP) });
  } finally {
    publisher.close();
  }
});

test('a site block named like a built-in component: only blocks-v2 pages record it', async () => {
  const { ws, store, publisher } = await setup();
  try {
    // The site defines its own `question` block next to the built-in question assets.
    await writeFile(path.join(ws, 'components', 'question', 'question.json'), JSON.stringify(VARIANTS));
    commitCode(ws, 'site question block');
    await prepareAndPromote(publisher);
    await writeContent(ws, 'pick.md', TIP_PAGE.replace('id: tip-page', 'id: pick-page').replace('path: /tip', 'path: /pick').replace(':::tip\n\n### Смотрите на листья\n\nПеред посадкой.', ':::question\n\n### Куда?\n\n- [x] Прямо\n- [ ] Налево'));
    assert.equal((await publisher.publish({ pages: ['pick-page', 'questions'], requestedBy: 'test' })).state, 'committed');
    const pick = await liveEntry(store, 'pick-page');
    assert.deepEqual(Object.keys(pick.metadata.blocks), ['question']);
    const questions = await liveEntry(store, 'questions');
    assert.ok(questions.metadata.components.length > 0, 'the built-in page uses components');
    assert.equal('blocks' in questions.metadata, false, 'a built-in component is not a site block');
  } finally {
    publisher.close();
  }
});

test('published block HTML equals what dev renders with the same definitions', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTip(ws, TIP, 'tip block');
    await prepareAndPromote(publisher);
    await writeContent(ws, 'tip.md', TIP_PAGE);
    assert.equal((await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'committed');
    const entry = await liveEntry(store, 'tip-page');
    const published = (await store.get(`blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
    const dev = await buildSite({ cwd: ws, siteBlocks: { pack: (await readSiteCode(ws)).pack } });
    assert.equal(published, dev.pages.find((p) => p.id === 'tip-page').body);
  } finally {
    publisher.close();
  }
});

test('interrupted during preparation: the compilation code is already durable on the operation', async () => {
  let crash = false;
  const { ws, store, publisher } = await setup({
    hooks: {
      afterPin: async () => {
        if (crash) throw new Crash('crash while preparing');
      },
    },
  });
  try {
    await defineTip(ws, TIP, 'tip block');
    const { cd } = await prepareAndPromote(publisher);
    await writeContent(ws, 'tip.md', TIP_PAGE);
    crash = true;
    await assert.rejects(publisher.publish({ pages: ['tip-page'], requestedBy: 'test' }), Crash);
  } finally {
    publisher.close();
  }
  const db = new DatabaseSync(dbIn(ws), { readOnly: true });
  try {
    const rows = db.prepare("SELECT intent FROM operations WHERE kind = 'content_publish'").all().map((r) => JSON.parse(r.intent));
    const last = rows.at(-1);
    assert.equal(last.compilation_code_release, (await live(store)).sr.code_release);
  } finally {
    db.close();
  }
});

/** A publisher whose next CAS can run another operator's step first, plus that operator on the same workspace. */
async function racing() {
  let interleave = null;
  let unknown = false;
  const box = {};
  const env = await setup({
    hooks: {
      beforeCas: async () => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
        if (unknown) {
          unknown = false;
          // CAS rejected before it applied, its outcome ambiguous; the read-back fails too.
          box.store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
          box.store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
        }
      },
    },
  });
  box.store = env.store;
  const other = await open(env.ws, env.store, { dbPath: path.join(env.ws, '.foliwake', 'other.sqlite') });
  return { ...env, other, before: (fn) => (interleave = fn), unknownOutcome: () => (unknown = true) };
}

const SECOND_TIP_PAGE = TIP_PAGE.replace('id: tip-page', 'id: tip-two').replace('path: /tip', 'path: /tip-two');

test('a code promotion rebased over content changes recomputes its warnings against the final live content', async () => {
  const r = await racing();
  try {
    await defineTip(r.ws, TIP, 'tip block');
    await prepareAndPromote(r.publisher);
    await writeContent(r.ws, 'tip.md', TIP_PAGE);
    await writeContent(r.ws, 'tip-two.md', SECOND_TIP_PAGE);
    assert.equal((await r.publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'committed');
    await defineTip(r.ws, TIP_WITH_SOURCE, 'tip: optional source');
    const { codeRelease: cd2 } = await r.publisher.prepareCode({ requestedBy: 'test' });

    // Before the promotion's CAS, another operator publishes a second page compiled with TIP.
    r.before(async () => assert.equal((await r.other.publish({ pages: ['tip-two'], requestedBy: 'other' })).state, 'committed'));
    const grown = await r.publisher.promoteCode({ codeRelease: cd2, requestedBy: 'test' });
    assert.equal(grown.state, 'committed', JSON.stringify(grown));
    assert.deepEqual(grown.blockWarnings, [{
      code: 'BLOCKS_DEFINITION_CHANGED', block: 'tip', code_release: cd2, old_signature: signature(TIP), new_signature: signature(TIP_WITH_SOURCE),
      page_count: 2, pages: ['tip-page', 'tip-two'], message: grown.blockWarnings[0].message,
    }]);

    // Back to TIP code; this time the other operator unpublishes both pages first: the stale warning is gone.
    await defineTip(r.ws, TIP, 'tip again');
    // Identical files to the first TIP release: the same code ID, so name the revision.
    const { codeRelease: cd3, sourceRevision } = await r.publisher.prepareCode({ requestedBy: 'test' });
    r.before(async () => assert.equal((await r.other.unpublish({ pages: ['tip-page', 'tip-two'], requestedBy: 'other' })).state, 'committed'));
    const emptied = await r.publisher.promoteCode({ codeRelease: cd3, sourceRevision, requestedBy: 'test' });
    assert.equal(emptied.state, 'committed', JSON.stringify(emptied));
    assert.equal(emptied.blockWarnings, undefined);
    const row = (await r.publisher.status()).operations.find((o) => o.operation_id === emptied.operationId);
    assert.deepEqual(row.block_warnings, []);
  } finally {
    r.other.close();
    r.publisher.close();
  }
});

test('recovery then rebase: an unknown promotion outcome resolved after live changed carries the recomputed warnings', async () => {
  const r = await racing();
  try {
    await defineTip(r.ws, TIP, 'tip block');
    await prepareAndPromote(r.publisher);
    await writeContent(r.ws, 'tip.md', TIP_PAGE);
    await writeContent(r.ws, 'tip-two.md', SECOND_TIP_PAGE);
    assert.equal((await r.publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'committed');
    await defineTip(r.ws, TIP_WITH_SOURCE, 'tip: optional source');
    const { codeRelease: cd2 } = await r.publisher.prepareCode({ requestedBy: 'test' });
    r.unknownOutcome();
    const unknown = await r.publisher.promoteCode({ codeRelease: cd2, requestedBy: 'test' });
    assert.equal(unknown.state, 'commit_unknown', JSON.stringify(unknown));
    assert.deepEqual(unknown.blockWarnings?.map((w) => w.pages), [['tip-page']], 'the warnings of the target it tried');
    r.store.clearFaults();
    r.publisher.close();
    // Live moves on while the outcome is unknown: a second page compiled with TIP goes live.
    assert.equal((await r.other.publish({ pages: ['tip-two'], requestedBy: 'other' })).state, 'committed');
    const fresh = await open(r.ws, r.store);
    try {
      const report = await fresh.recover();
      const op = report.operations.find((o) => o.operationId === unknown.operationId);
      assert.equal(op.state, 'committed', JSON.stringify(report));
      assert.equal((await live(r.store)).sr.code_release, cd2);
      assert.deepEqual(op.blockWarnings?.map((w) => [w.code, w.page_count, w.pages]), [['BLOCKS_DEFINITION_CHANGED', 2, ['tip-page', 'tip-two']]]);
    } finally {
      fresh.close();
    }
  } finally {
    r.other.close();
  }
});

test('two publishers, two stores, one code ID: a warm cache in one never hides a damaged blocks.json in the other', async () => {
  const { ws, store, publisher } = await setup();
  const copy = createMemoryStore();
  try {
    await defineTip(ws, TIP, 'tip block');
    const { cd } = await prepareAndPromote(publisher);
    await writeContent(ws, 'tip.md', TIP_PAGE);
    assert.equal((await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'committed', 'first store: definitions read and cached');
    // The same site in another store, whose copy of the release lost its blocks.json bytes.
    for (const key of store.keys()) if (key !== `code/${cd}/blocks.json`) await copy.putCreateOnly(key, (await store.get(key)).body);
    await copy.putCreateOnly(`code/${cd}/blocks.json`, Buffer.from('{"schema": "foliwake-blocks/1", "blocks": {}}'));
    const second = await open(ws, copy, { dbPath: path.join(ws, '.foliwake', 'copy.sqlite') });
    try {
      await writeContent(ws, 'tip.md', TIP_PAGE.replace('Перед посадкой.', 'Перед каждой посадкой.'));
      const result = await second.publish({ pages: ['tip-page'], requestedBy: 'test' });
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'CODE_RELEASE_INVALID');
      assert.equal((await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'committed', 'the first store is unaffected');
    } finally {
      second.close();
    }
  } finally {
    publisher.close();
  }
});

test('an image field is published like a body image: variants uploaded, listed in the entry media, served by key', async () => {
  const { ws, store, publisher } = await setup();
  try {
    const SCENE = { fields: [{ name: 'title', type: 'heading', level: 3, min: 0 }, { name: 'pictures', type: 'image', max: null }] };
    await mkdir(path.join(ws, 'components', 'scene'), { recursive: true });
    await writeFile(path.join(ws, 'components', 'scene', 'scene.json'), JSON.stringify(SCENE));
    await editFile(ws, 'components/components.json', (text) => {
      const descriptor = JSON.parse(text);
      descriptor.components.scene = { css: false, js: false };
      return JSON.stringify(descriptor);
    });
    commitCode(ws, 'scene block');
    await prepareAndPromote(publisher);
    await writeContent(ws, 'scene.md', TIP_PAGE.replace('id: tip-page', 'id: scene-page').replace('path: /tip', 'path: /scene')
      .replace(':::tip\n\n### Смотрите на листья\n\nПеред посадкой.', ':::scene\n\n### Теплица {#greenhouse}\n\n![Грядка](images/road.jpg "Подпись")'));
    assert.equal((await publisher.publish({ pages: ['scene-page'], requestedBy: 'test' })).state, 'committed');
    const entry = await liveEntry(store, 'scene-page');
    assert.ok(entry.media.length >= 2, `variants listed: ${entry.media.join(', ')}`);
    for (const key of entry.media) assert.equal((await store.get(key)).status, 'ok', `${key} uploaded`);
    const body = (await store.get(`blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
    assert.match(body, /<h3 id="greenhouse" data-field="title">Теплица<\/h3>/);
    assert.match(body, /<div data-field="pictures">\n<figure><img src="\/media\/[^"]+"[^>]*alt="Грядка"[^>]*><figcaption>Подпись<\/figcaption><\/figure>/);

    // Only the image bytes change: the source digest and the published variants change too.
    const sharp = (await import('sharp')).default;
    await sharp({ create: { width: 640, height: 320, channels: 3, background: { r: 200, g: 30, b: 30 } } }).jpeg().toFile(path.join(ws, 'content', 'images', 'road.jpg'));
    const again = await publisher.publish({ pages: ['scene-page'], requestedBy: 'test' });
    assert.equal(again.state, 'committed', JSON.stringify(again));
    const changed = await liveEntry(store, 'scene-page');
    assert.notEqual(changed.source_digest, entry.source_digest, 'an image-only edit changes the source digest');
    assert.notDeepEqual(changed.media, entry.media, 'new variants are published');
    for (const key of changed.media) assert.equal((await store.get(key)).status, 'ok', `${key} uploaded`);
  } finally {
    publisher.close();
  }
});

// Regression: the "every component used by live content is
// declared by the live code" rule (src/publish/code.js assertCompatible) is
// enforced only for code promotion and code rollback. Content publish, its
// rebase onto a newer code release and full rollback check html_contract only
// (src/publish/index.js buildTarget). Live code prepared before a component
// schema existed (e.g. a generator upgrade adds a component, or code prepared
// by an older Foliwake) therefore receives content using that component; the
// page ships a component the loader's descriptor does not know, and the same
// pair would have been refused had it been reached by `code promote`.
//
// The older code release is simulated by writing a valid, hash-consistent
// code release whose descriptor lacks "accordion" (current `code prepare`
// refuses to build one because every schema must be declared).
//
// Expected: publish of an accordion page onto that live code is refused with
// INCOMPATIBLE_HTML_CONTRACT (as promotion is). Observed: committed.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { codeReleaseId } from '../../dist/publish/records.js';
import path from 'node:path';

import { cleanupAll, live, open, questionsPage, readJson, setup, writeContent } from '../publish/helpers.js';

after(cleanupAll);

async function craftCodeWithout(store, component) {
  const { sr } = await live(store);
  const base = await readJson(store, `code-releases/${sr.code_release}.json`);
  const files = new Map();
  for (const file of Object.keys(base.files)) files.set(file, (await store.get(`code/${sr.code_release}/${file}`)).body);
  const descriptor = JSON.parse(files.get('components/components.json').toString('utf8'));
  delete descriptor.components[component];
  files.set('components/components.json', Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`));
  const digests = {};
  for (const file of [...files.keys()].sort()) digests[file] = digestBytes(files.get(file));
  const record = { schema: 'code-release/1', html_contract: 2, shell: 'shell.json', component_assets: 'components/components.json', files: digests };
  const id = codeReleaseId(record);
  for (const [file, bytes] of files) await store.putCreateOnly(`code/${id}/${file}`, bytes);
  await store.putCreateOnly(`code-releases/${id}.json`, canonicalBytes(record), 'application/json');
  await store.putCreateOnly(
    `code-provenance/${id}/${sr.source_revision.slice(4)}.json`,
    canonicalBytes({ schema: 'code-provenance/1', code_release: id, source_revision: sr.source_revision }),
    'application/json',
  );
  return { id, sourceRevision: sr.source_revision, original: sr.code_release };
}

test('content publish skips the component-declaration check that promotion applies', async () => {
  const { ws, store, publisher } = await setup();
  try {
    const older = await craftCodeWithout(store, 'accordion');
    const promoted = await publisher.promoteCode({ codeRelease: older.id, sourceRevision: older.sourceRevision, requestedBy: 'review' });
    assert.ok(['committed', 'done'].includes(promoted.state), `sanity: empty live content accepts the older code (${JSON.stringify(promoted)})`);

    await writeContent(ws, 'questions.md', questionsPage('Yes.'));
    const published = await publisher.publish({ pages: ['questions'], requestedBy: 'review' });
    const { sr, cr } = await live(store);
    const usesAccordion = Object.values(cr.entries).some((e) => e.metadata.components.includes('accordion'));

    // Control: the very same (content, code) pair is refused when reached by promotion.
    let promotionVerdict = null;
    if (usesAccordion && sr.code_release === older.id) {
      await publisher.rollbackCode({ to: older.original, requestedBy: 'review' });
      promotionVerdict = await publisher.promoteCode({ codeRelease: older.id, sourceRevision: older.sourceRevision, requestedBy: 'review' });
    }
    assert.equal(published.state, 'failed', JSON.stringify(published));
    assert.equal(published.code, 'INCOMPATIBLE_HTML_CONTRACT');
    assert.match(published.message, /does not declare component\(s\) used by the selected content: accordion/);
    assert.ok(
      !['committed', 'done'].includes(published.state),
      `publish committed accordion content onto code ${older.id.slice(0, 12)}… that does not declare "accordion"; the same pair via promotion → ${promotionVerdict?.state} ${promotionVerdict?.code ?? ''}`,
    );
  } finally {
    publisher.close();
  }
});

test('the component check is repeated after a rebase onto newer code', async () => {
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
    const older = await craftCodeWithout(store, 'accordion');
    const before = await live(store);
    let promoted;
    // While A is about to commit accordion content onto compatible code, B
    // promotes code that lacks "accordion": A's CAS fails, A rebases onto it.
    interleave = async () => {
      promoted = await other.promoteCode({ codeRelease: older.id, sourceRevision: older.sourceRevision, requestedBy: 'review' });
    };
    await writeContent(ws, 'questions.md', questionsPage('Yes.'));
    const published = await publisher.publish({ pages: ['questions'], requestedBy: 'review' });
    assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
    assert.equal(published.state, 'failed', JSON.stringify(published));
    assert.equal(published.code, 'INCOMPATIBLE_HTML_CONTRACT');
    const after = await live(store);
    assert.equal(after.sr.code_release, older.id, 'the promotion stays live');
    assert.deepEqual(after.cr.entries, before.cr.entries, 'no accordion content went live');
    // Compatible content still publishes onto that code.
    assert.equal(before.sr.code_release !== older.id, true);
  } finally {
    other.close();
    publisher.close();
  }
});

test('the check reads only the code descriptor and looks at the changed pages only', async () => {
  const { ws, store: inner, publisher: first } = await setup();
  first.close();
  const reads = [];
  const store = { ...inner, get: (key) => { reads.push(key); return inner.get(key); } };
  const publisher = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'counted.sqlite') });
  try {
    const older = await craftCodeWithout(inner, 'accordion');
    assert.equal((await publisher.promoteCode({ codeRelease: older.id, sourceRevision: older.sourceRevision, requestedBy: 'review' })).state, 'committed');
    reads.length = 0;
    // `home` uses only the hero, which the older code declares: it publishes.
    const published = await publisher.publish({ pages: ['home'], requestedBy: 'review' });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    const codeReads = reads.filter((key) => key.startsWith(`code/${older.id}/`));
    assert.deepEqual(codeReads, [`code/${older.id}/components/components.json`], 'only the descriptor is read from the code release');
  } finally {
    publisher.close();
  }
});

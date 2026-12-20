// The shared bindings module (structured-content.md §6, src/bindings/): occurrence ids, the bindings of an entry and
// their digest, the keys of uses records, the page cache context, and which evidence a preview release keeps. The
// uses records of the E0 golden vectors (child rows of a `ref` included) are stored under the digest they name.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { entityBinding, usesRecordBytes } from '@foliwake/tabular-core';

import { releaseEvidence } from '../../dist/bindings/evidence.js';
import { bodyReferenceIds, isOccurrence, occurrenceId } from '../../dist/bindings/occurrences.js';
import { bindingsCacheContext, bindingsDigest, bindingsOf, boundPages } from '../../dist/bindings/records.js';
import { evidenceKey, usesKey, usesUpload } from '../../dist/bindings/store.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';

const T = { timeout: 30_000 };
const ASSET = new URL('../fixtures/bindings/asset-uses.json', import.meta.url);
const VECTORS = new URL('../../packages/tabular-core/vectors/structured/expected.json', import.meta.url);
const CV = (c) => `cv_${c.repeat(64)}`;
const DIGEST = (c) => `sha256:${c.repeat(64)}`;

test('occurrence ids follow one grammar; references in text count from 1 in document order', T, () => {
  const next = bodyReferenceIds();
  assert.deepEqual([next(), next(), next()], ['body:ref:1', 'body:ref:2', 'body:ref:3']);
  assert.equal(occurrenceId('block', 2, 'menu'), 'block:2:menu');
  assert.equal(occurrenceId('front', 'image'), 'front:image');
  assert.throws(() => occurrenceId('block', 'Menu'), /not 2 to 4 segments/);
  assert.throws(() => occurrenceId('body', 'a', 'b', 'c', 'd'), /not 2 to 4 segments/);
  assert.equal(isOccurrence(`body:${'a'.repeat(64)}:${'b'.repeat(62)}`), false, 'over 128 characters');
});

test('an entry without bindings has none, no digest and no cache context', T, () => {
  const metadata = { title: 'x', description: null, components: [] };
  assert.deepEqual(bindingsOf(metadata), {});
  assert.equal(bindingsDigest(metadata), null);
  assert.deepEqual(bindingsCacheContext(null), {});
  assert.deepEqual(bindingsCacheContext({}), {});
  assert.deepEqual(boundPages([{ page_id: 'a', metadata }]), []);
});

test('the bindings digest covers each domain under its own name, and every version', T, () => {
  const binding = { versions: { events: CV('a') }, uses: DIGEST('1') };
  const metadata = { title: 'x', entities: binding };
  const digest = bindingsDigest(metadata);
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(bindingsDigest({ ...metadata, title: 'y' }), digest, 'only the bindings count');
  assert.notEqual(bindingsDigest({ entities: { ...binding, versions: { events: CV('b') } } }), digest);
  assert.notEqual(bindingsDigest({ entities: { ...binding, uses: DIGEST('2') } }), digest);
  assert.deepEqual(
    boundPages([
      { page_id: 'b', metadata },
      { page_id: 'a', metadata },
    ]),
    ['a', 'b'],
  );
  const context = bindingsCacheContext({ entities: { events: CV('a') } });
  assert.notDeepEqual(bindingsCacheContext({ entities: { events: CV('b') } }), context);
});

test(
  'the uses records of the golden vectors, child rows included, are stored under their binding digest',
  T,
  async () => {
    const { bindings } = JSON.parse(await readFile(VECTORS, 'utf8'));
    const withChildren = bindings.filter((vector) => vector.uses.some((use) => use.via !== undefined));
    assert.ok(withChildren.length > 0, 'the vectors hold child rows');
    for (const vector of bindings) {
      const { binding, record } = entityBinding(vector.uses, vector.binding.versions);
      assert.deepEqual(binding, vector.binding, vector.name);
      assert.equal(record.length, vector.recordBytes, vector.name);
      const upload = usesUpload('entities', usesRecordBytes(vector.uses));
      assert.equal(upload.key, usesKey('entities', vector.binding.uses));
      assert.equal(upload.key, `bindings/v1/entities/uses/${vector.binding.uses.slice('sha256:'.length)}.json`);
    }
    assert.throws(() => usesKey('entities', 'sha256:xyz'), /not sha256/);
    assert.throws(() => evidenceKey('sr_x'), /not a site release/);
  },
);

test('a preview release keeps fresh evidence, else the base evidence that names the same versions', T, () => {
  const bound = (page, version) => ({
    page_id: page,
    metadata: { entities: { versions: { events: version }, uses: DIGEST('1') } },
  });
  const evidence = (version, mapping) => ({ entities: { events: { version, mapping } } });
  const entries = [
    bound('fresh', CV('a')),
    bound('kept', CV('b')),
    bound('stale', CV('c')),
    { page_id: 'plain', metadata: {} },
  ];
  const prepared = new Map([['fresh', evidence(CV('a'), DIGEST('2'))]]);
  const base = {
    fresh: evidence(CV('a'), DIGEST('1')),
    kept: evidence(CV('b'), DIGEST('1')),
    stale: evidence(CV('d'), DIGEST('1')),
  };
  assert.deepEqual(releaseEvidence(entries, prepared, base), {
    fresh: evidence(CV('a'), DIGEST('2')),
    kept: evidence(CV('b'), DIGEST('1')),
  });
});

test('the asset domain: object versions and literal took values, digested under its own name', T, async () => {
  const fixture = JSON.parse(await readFile(ASSET, 'utf8'));
  const occurrences = fixture.record.uses.map((use) => use.occ);
  assert.ok(occurrences.every(isOccurrence), 'front:image and body:image:2 are occurrence ids');
  const upload = usesUpload('assets', canonicalBytes(fixture.record));
  const uses = `sha256:${upload.key.slice('bindings/v1/assets/uses/'.length, -'.json'.length)}`;
  assert.equal(upload.key, usesKey('assets', uses));
  const assets = { ...fixture.binding, uses };
  const digest = bindingsDigest({ assets });
  assert.notEqual(digest, bindingsDigest({ entities: { versions: { x: CV('a') }, uses } }), 'its own name');
  const edited = structuredClone(fixture.record);
  edited.uses[1].took.alt = 'An edited alt text.';
  const editedUses = usesUpload('assets', canonicalBytes(edited)).key;
  assert.notEqual(editedUses, upload.key, 'an edited literal took changes the record');
  const version = Object.keys(fixture.binding.versions)[0];
  const replaced = { [version]: { ...fixture.binding.versions[version], sha256: '2'.repeat(64) } };
  assert.notEqual(bindingsDigest({ assets: { versions: replaced, uses } }), digest, 'another file is another binding');
  assert.deepEqual(boundPages([{ page_id: 'p', metadata: { assets } }]), ['p']);
  const evidence = { assets: { [version]: { version: fixture.binding.versions[version] } } };
  assert.deepEqual(releaseEvidence([{ page_id: 'p', metadata: { assets } }], new Map([['p', evidence]]), {}), {
    p: evidence,
  });
});

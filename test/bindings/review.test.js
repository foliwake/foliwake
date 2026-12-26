// The review comparison and the retention walk of the shared bindings module (structured-content.md §6.7, §4.4),
// for any binding domain. With code pending, a changed, missing or added occurrence changes the uses digest, so the
// bindings differ; an asset binding counts as much as an entity binding. The walk names each uses record once,
// each bound version's objects through its domain, and the evidence of a preview release.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bindingRoots, isRetained } from '../../dist/bindings/retention.js';
import { compareWithReview, sameBindings, samePageInputs } from '../../dist/bindings/review.js';
import { evidenceKey, putBindingRecord, usesKey } from '../../dist/bindings/store.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const T = { timeout: 30_000 };
const CV = (c) => `cv_${c.repeat(64)}`;
const DIGEST = (c) => `sha256:${c.repeat(64)}`;
const PAGE = { path: '/history', source_digest: DIGEST('5') };
const bound = (uses, versions = { events: CV('a') }) => ({ ...PAGE, metadata: { entities: { versions, uses } } });

const pending = { pending: true, sameEntry: () => assert.fail('the whole entry is not compared with code pending') };

test('with code pending: path, source and bindings decide; a changed, missing or added use is refused', T, () => {
  const reviewed = bound(DIGEST('1'));
  assert.equal(compareWithReview(reviewed, bound(DIGEST('1')), pending), 'same');
  assert.equal(compareWithReview(reviewed, bound(DIGEST('2')), pending), 'bindings', 'a changed or missing use');
  const added = {
    ...PAGE,
    metadata: { entities: { versions: { events: CV('a'), places: CV('b') }, uses: DIGEST('3') } },
  };
  assert.equal(compareWithReview(reviewed, added, pending), 'bindings', 'an added use of another collection');
  assert.equal(compareWithReview(reviewed, { ...PAGE, metadata: {} }, pending), 'bindings', 'no use at all');
  assert.equal(compareWithReview({ ...PAGE, metadata: {} }, reviewed, pending), 'bindings', 'a use the review lacks');
  assert.equal(compareWithReview(reviewed, { ...bound(DIGEST('1')), source_digest: DIGEST('6') }, pending), 'source');
  assert.equal(compareWithReview(reviewed, { ...bound(DIGEST('1')), path: '/moved' }, pending), 'path');
  const asset = { assets: { versions: { 'as_x@1': { sha256: 'x' } }, uses: DIGEST('4') } };
  const withAsset = { ...PAGE, metadata: { ...reviewed.metadata, ...asset } };
  assert.equal(compareWithReview(reviewed, withAsset, pending), 'bindings', 'every domain is compared');
  assert.equal(sameBindings({ title: 'a' }, { title: 'b' }), true, 'two pages without bindings');
});

test('without code pending the whole entry decides, bindings or not', T, () => {
  const reviewed = bound(DIGEST('1'));
  const whole = (same) => ({ pending: false, sameEntry: () => same });
  assert.equal(compareWithReview(reviewed, bound(DIGEST('1')), whole(false)), 'entry', 'other HTML, equal bindings');
  assert.equal(compareWithReview(reviewed, bound(DIGEST('2')), whole(true)), 'same', 'the digest covers bindings');
});

test('the retention walk: uses records, each version once through its domain, and evidence', T, async () => {
  const store = createMemoryStore();
  const asked = [];
  const domains = {
    entities: {
      roots: async (_store, name, version) => {
        asked.push(`${name}@${version}`);
        return { keys: [`v/${version}`], prefixes: [`d/${version}/`] };
      },
    },
  };
  const sr = `sr_${'c'.repeat(32)}`;
  const page = { entities: { events: { version: CV('e'), mapping: DIGEST('9') } } };
  await putBindingRecord(store, evidenceKey(sr), {
    schema: 'binding-evidence/1',
    site_release: sr,
    pages: { p: page },
  });
  const entries = [bound(DIGEST('1')), bound(DIGEST('1')), bound(DIGEST('2'), { events: CV('d') }), { metadata: {} }];
  const roots = await bindingRoots(store, [{ entries }, { entries: [], evidence: sr }], domains);
  assert.deepEqual(asked, [`events@${CV('a')}`, `events@${CV('d')}`, `events@${CV('e')}`]);
  assert.ok(roots.keys.has(usesKey('entities', DIGEST('1'))) && roots.keys.has(usesKey('entities', DIGEST('2'))));
  assert.ok(roots.keys.has(evidenceKey(sr)));
  assert.ok(isRetained(roots, `d/${CV('a')}/sha256-anything.json`));
  assert.equal(isRetained(roots, `v/${CV('f')}`), false);
});

test('pages of other code are the same when their source and bindings are; an unknown source never is', () => {
  const digest = (digit) => `sha256:${digit.repeat(64)}`;
  const page = (source, uses) => ({
    source_digest: source,
    metadata: uses === undefined ? null : { title: uses, entities: { versions: { events: 'cv_1' }, uses } },
  });
  assert.equal(samePageInputs(page('a', digest('1')), page('a', digest('1'))), true);
  assert.equal(samePageInputs(page('a', digest('1')), page('a', digest('2'))), false);
  assert.equal(samePageInputs(page('a', digest('1')), page('a')), false);
  assert.equal(samePageInputs(page('a'), page('b')), false);
  assert.equal(samePageInputs(page(null), page(null)), false);
});

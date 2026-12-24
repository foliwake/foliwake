// Units of the catalog journal (docs/contracts/media-catalog.md §2.2, §3.3): admission and its limits, the classifier
// of raw bytes, the root classification rules in their order, genesis, the consistency rules and the warm validator.
// The classifier tests work on bytes; the reference readers (store-rules.test.js) cannot see bytes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';

import { CatalogError, MAX_CHANGES, MAX_ENTRY_BYTES, newRequestId, requestTime } from '../../dist/catalog/index.js';
import { admit, largestEntryBytes } from '../../dist/catalog/journal/admission.js';
import { classifyRoot, genesisProblem, lineageOf, rootInconsistency } from '../../dist/catalog/journal/root.js';
import { classify, entryCheck } from '../../dist/catalog/journal/stored.js';
import { nestsWithin } from '../../dist/catalog/rules/values.js';
import { ENTRIES, IMAGE, SCOPE, T, genesisOf, vector } from './helpers.js';
import { BY, createPicture } from './journal-helpers.js';

const EPOCHS = vector('epochs.json');
const ROOT = EPOCHS.objects.find(({ key }) => key === 'catalog/v1/epoch.json').record;
const NOW = new Date('2026-01-06T09:00:00Z');
const AT = requestTime(NOW);

const codeOf = (code, problem) => (error) => {
  assert.ok(error instanceof CatalogError, String(error));
  assert.equal(error.code, code, error.message);
  if (problem) assert.match(error.message, problem);
  return true;
};

const editOf = (title) => ({ op: 'item.edit', item: IMAGE, expect: { rev: 1 }, set: { title } });
const requestOf = (changes, at = AT) => ({ id: newRequestId(at), by: BY, changes });

/** Nested arrays around a text, `levels` deep. */
function nested(levels) {
  let value = 'x';
  for (let level = 0; level < levels; level += 1) value = [value];
  return value;
}

test('admission: each failure code, in the order of the contract', T, () => {
  const ok = requestOf([editOf('A')]);
  assert.throws(() => admit(SCOPE, null, NOW), codeOf('CATALOG_REQUEST_INVALID', /\{id, by, changes\}/));
  assert.throws(() => admit(SCOPE, { ...ok, extra: 1 }, NOW), codeOf('CATALOG_REQUEST_INVALID'));
  assert.throws(() => admit(SCOPE, { ...ok, id: 'rq_bad' }, NOW), codeOf('CATALOG_REQUEST_INVALID', /request id/));
  const unreal = { ...ok, id: 'rq_20260231T090000Z_0a1b2c3d4e5f' };
  assert.throws(() => admit(SCOPE, unreal, NOW), codeOf('CATALOG_REQUEST_INVALID', /real time/));
  assert.throws(() => admit(SCOPE, { ...ok, by: '' }, NOW), codeOf('CATALOG_REQUEST_INVALID', /principal/));
  assert.throws(() => admit(SCOPE, { ...ok, changes: [] }, NOW), codeOf('CATALOG_REQUEST_INVALID'));
  const opening = { op: 'epoch.open', previous: null, last_seq: 0, last_entry: null };
  assert.throws(() => admit(SCOPE, requestOf([opening]), NOW), codeOf('CATALOG_REQUEST_INVALID', /epoch\.open/));
  const job = { op: 'job.start', job: 'j' };
  assert.throws(() => admit(SCOPE, requestOf([job]), NOW), codeOf('CATALOG_REQUEST_INVALID', /does not know/));
  const fraction = { ...editOf('A'), expect: { rev: 1.5 } };
  assert.throws(() => admit(SCOPE, requestOf([fraction]), NOW), codeOf('CATALOG_REQUEST_INVALID', /canonical/));
  const old = requestOf([editOf('A')], requestTime(new Date(NOW.getTime() - 24 * 3600_000 - 1000)));
  assert.throws(() => admit(SCOPE, old, NOW), codeOf('CATALOG_REQUEST_EXPIRED'));
  const ahead = requestOf([editOf('A')], requestTime(new Date(NOW.getTime() + 5 * 60_000 + 1000)));
  assert.throws(() => admit(SCOPE, ahead, NOW), codeOf('CATALOG_REQUEST_AHEAD'));
  const dayOld = requestTime(new Date(NOW.getTime() - 24 * 3600_000));
  assert.equal(admit(SCOPE, requestOf([editOf('A')], dayOld), NOW).request.at, dayOld, 'exactly 24 hours is taken');
});

test('admission: 2,000 changes are taken, 2,001 are too many', T, () => {
  const many = (count) => requestOf(Array.from({ length: count }, (_, n) => editOf(`t${n}`)));
  assert.equal(admit(SCOPE, many(MAX_CHANGES), NOW).changes.length, MAX_CHANGES);
  assert.throws(() => admit(SCOPE, many(MAX_CHANGES + 1), NOW), codeOf('CATALOG_TOO_MANY_CHANGES'));
});

test('admission: nesting of 32 levels passes the nesting check, 33 levels do not', T, () => {
  assert.equal(nestsWithin(nested(32), 32), true, '32 levels: a text inside 32 arrays');
  assert.equal(nestsWithin(nested(33), 32), false);
  // The request, its list of changes, the change and its set are four levels; the title adds the rest.
  const at32 = { ...requestOf([editOf('A')]), changes: [{ ...editOf('A'), set: { title: nested(28) } }] };
  assert.equal(nestsWithin(at32, 32), true);
  assert.throws(() => admit(SCOPE, at32, NOW), codeOf('CATALOG_REQUEST_INVALID', /set\.title is not a text/));
  const at33 = { ...at32, changes: [{ ...editOf('A'), set: { title: nested(29) } }] };
  assert.equal(nestsWithin(at33, 32), false);
  assert.throws(() => admit(SCOPE, at33, NOW), codeOf('CATALOG_REQUEST_INVALID', /deeper than 32/));
});

/** A request whose largest entry is exactly `bytes` long: one title padded to that size. */
function requestOfSize(bytes) {
  const base = requestOf([editOf('')]);
  const admitted = admit(SCOPE, base, NOW);
  const size = largestEntryBytes(SCOPE, admitted.request, admitted.changes);
  return { ...base, changes: [editOf('x'.repeat(bytes - size))] };
}

test('admission: the largest envelope at 1,048,575 and 1,048,576 bytes is taken, at 1,048,577 refused', T, () => {
  for (const bytes of [MAX_ENTRY_BYTES - 1, MAX_ENTRY_BYTES]) {
    const admitted = admit(SCOPE, requestOfSize(bytes), NOW);
    assert.equal(largestEntryBytes(SCOPE, admitted.request, admitted.changes), bytes);
  }
  assert.throws(() => admit(SCOPE, requestOfSize(MAX_ENTRY_BYTES + 1), NOW), codeOf('CATALOG_REQUEST_TOO_LARGE'));
});

test('admission: a caller that changes its request object later changes nothing admitted', T, () => {
  const request = requestOf([createPicture(SCOPE, 'a/b')]);
  const admitted = admit(SCOPE, request, NOW);
  const payload = admitted.request.payload;
  request.changes[0].path = 'c/d';
  request.changes.push(editOf('B'));
  request.id = 'rq_changed';
  assert.equal(admitted.changes.length, 1);
  assert.equal(admitted.changes[0].path, 'a/b');
  assert.equal(digestRecord(admitted.changes), payload);
});

const entryAt = (seq) => ENTRIES[seq - 1];
const check = entryCheck(SCOPE, ENTRIES[0].epoch, 2);
const outcome = (body) => ({ status: 'ok', body: Buffer.from(body), token: '"t"' });
const KEY = 'catalog/v1/journal/x/000000000002.json';

test('the classifier: canonical bytes are valid; other encodings of one record are damaged', T, () => {
  const canonical = canonicalBytes(entryAt(2));
  assert.equal(classify(outcome(canonical), KEY, check).kind, 'valid');
  const spaced = JSON.stringify(entryAt(2), null, 1);
  assert.match(classify(outcome(spaced), KEY, check).reason, /not stored as canonical JSON/);
  const escaped = canonical.toString('utf8').replace('—', '\\u2014');
  assert.notEqual(escaped, canonical.toString('utf8'));
  assert.match(classify(outcome(escaped), KEY, check).reason, /not stored as canonical JSON/);
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonical]);
  assert.equal(classify(outcome(bom), KEY, check).kind, 'damaged');
  assert.match(classify(outcome('{"a":'), KEY, check).reason, /does not parse/);
  assert.match(classify(outcome('{"a":1.5}'), KEY, check).reason, /canonical/);
  const deep = canonicalBytes({ deep: nested(40) });
  assert.match(classify(outcome(deep), KEY, check).reason, /deeper than 32/);
});

test('the classifier: the key read and the scope are part of a record', T, () => {
  const other = entryCheck(SCOPE, ENTRIES[0].epoch, 3);
  assert.match(classify(outcome(canonicalBytes(entryAt(2))), KEY, other).reason, /stored under another key/);
  const elsewhere = entryCheck({ org: 'default', site: 'other' }, ENTRIES[0].epoch, 2);
  assert.match(classify(outcome(canonicalBytes(entryAt(2))), KEY, elsewhere).reason, /another scope/);
  assert.equal(classify({ status: 'missing' }, KEY, check).kind, 'missing');
  for (const status of ['ambiguous', 'unavailable']) {
    assert.equal(classify({ status, error: new Error('x') }, KEY, check).kind, 'unknown');
  }
  assert.equal(classify({ status: 'unsupported', error: new Error('x') }, KEY, check).kind, 'unsupported');
  assert.equal(classify({ status: 'integrity', error: new Error('x') }, KEY, check).kind, 'damaged');
});

test('root classification, rules 1 to 8, in order', T, () => {
  const kind = (record) => classifyRoot(record, SCOPE).kind;
  assert.equal(kind(ROOT), 'supported', 'rule 5');
  assert.equal(kind([]), 'damaged', 'rule 1: not an object');
  assert.equal(kind({ ...ROOT, schema: 2 }), 'damaged', 'rule 1: no text schema');
  assert.equal(kind({ ...ROOT, schema: 'catalog-epoch/1' }), 'unsupported', 'rule 2: v1');
  assert.equal(kind({ ...ROOT, schema: 'catalog-epoch/3', extra: 'anything' }), 'unsupported', 'rule 2: v3');
  assert.equal(kind({ ...ROOT, schema: 'catalog-epoch/02' }), 'damaged', 'rule 3');
  assert.equal(kind({ ...ROOT, schema: 'catalog-epoch/1000000000' }), 'unsupported', 'rule 2: no digit ceiling');
  assert.equal(kind({ ...ROOT, schema: `catalog-epoch/${'7'.repeat(60)}` }), 'unsupported', 'rule 2: never a number');
  assert.equal(kind({ ...ROOT, generation: 0 }), 'damaged', 'rule 4');
  assert.equal(kind({ ...ROOT, admin: {} }), 'damaged', 'rule 6: active with administrative data');
  assert.equal(kind({ ...ROOT, state: 'future', admin: {} }), 'unsupported', 'rule 7');
  assert.equal(kind({ ...ROOT, state: 'stopped', admin: { by: 'x' } }), 'unsupported', 'rule 7: reserved');
  assert.equal(kind({ ...ROOT, state: 'future', admin: null }), 'damaged', 'rule 8');
  assert.equal(kind({ ...ROOT, state: 'future', admin: {}, generation: 0 }), 'damaged', 'rule 4 before 7');
});

test('root consistency and generation rules', T, () => {
  assert.equal(rootInconsistency(ROOT), null);
  const ref = (seq, n) => ({ seq, entry: `sha256:${String(n).repeat(64)}` });
  const first = { ...ROOT, previous: null, opening: ref(1, 1), tip: ref(20, 2), generation: 1 };
  assert.match(rootInconsistency(first), /fewer generations/, 'previous null, opening 1, tip 20, generation 1');
  assert.equal(rootInconsistency({ ...first, generation: 20 }), null);
  assert.match(rootInconsistency({ ...first, tip: ref(1, 2), generation: 1 }), /names another entry/);
  assert.equal(rootInconsistency({ ...first, tip: ref(1, 1), generation: 1 }), null, 'the founding root');
  assert.match(rootInconsistency({ ...ROOT, generation: 1 }), /fewer generations than commits/);
  assert.equal(rootInconsistency({ ...ROOT, generation: 2 }), null, 'a reopened epoch needs one per commit');
});

test('genesis grammar: exactly four fields, of this scope', T, () => {
  const genesis = genesisOf(ENTRIES[0]);
  assert.equal(genesisProblem(genesis, SCOPE), null);
  assert.match(genesisProblem({ ...genesis, extra: 1 }, SCOPE), /other fields/);
  assert.match(genesisProblem({ ...genesis, schema: 'catalog-genesis/2' }, SCOPE), /schema/);
  assert.match(genesisProblem({ ...genesis, scope: { org: 'default', site: 'x' } }, SCOPE), /another scope/);
  assert.match(genesisProblem({ ...genesis, epoch: 'ep_bad' }, SCOPE), /bad epoch/);
  assert.match(genesisProblem({ ...genesis, opening: 'sha256:ab' }, SCOPE), /bad opening/);
});

test('the warm validator, one case per clause', T, () => {
  const bytes = (root) => canonicalBytes(root);
  const seen = { root: ROOT, bytes: bytes(ROOT) };
  const next = (changes) => {
    const root = { ...ROOT, ...changes };
    return { root, bytes: bytes(root) };
  };
  const commit = { generation: ROOT.generation + 1, tip: { seq: ROOT.tip.seq + 1, entry: `sha256:${'c'.repeat(64)}` } };
  assert.equal(lineageOf(seen, next(commit)).kind, 'ok', 'one commit');
  assert.equal(lineageOf(seen, seen).kind, 'ok', 'the same root');
  assert.equal(lineageOf(seen, next({ epoch: 'ep_7h1k4m8q2t6v9x3z5b0d' })).kind, 'changed');
  for (const changed of [
    { previous: 'ep_7h1k4m8q2t6v9x3z5b0d' },
    { opening: { ...ROOT.opening, seq: 9 } },
    { state: 'stopped' },
    { scope: { org: 'other', site: 'example' } },
  ]) {
    assert.equal(lineageOf(seen, next({ ...commit, ...changed })).kind, 'broken', JSON.stringify(changed));
  }
  assert.equal(lineageOf(seen, next({ ...commit, generation: ROOT.generation + 2 })).kind, 'broken', 'gap');
  const back = { generation: ROOT.generation - 1, tip: { seq: ROOT.tip.seq - 1, entry: ROOT.opening.entry } };
  assert.equal(lineageOf(seen, next(back)).kind, 'broken', 'backwards');
  const sameGeneration = { tip: { ...ROOT.tip, entry: `sha256:${'d'.repeat(64)}` } };
  assert.equal(lineageOf(seen, next(sameGeneration)).kind, 'broken', 'equal generation, other bytes');
});

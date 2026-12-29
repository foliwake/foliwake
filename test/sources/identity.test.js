// Order-independent persisted identity (fix rounds
// 1 and 2): the pure decision bindPageIds() over bindings, the page ledger and
// ownership acceptances.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bindKey, bindPageIds, boundSourceProblems, namespacedPageId, publishedPathClashes } from '../../dist/sources/identity.js';

const p = (path) => ({ kind: 'prefix', path });
const e = (path) => ({ kind: 'exact', path });
const SOURCES = [
  { id: 'content', primary: true, ownership: [e('/'), p('/intro'), p('/help')] },
  { id: 'docs', primary: false, ownership: [p('/docs')] },
  { id: 'guides', primary: false, ownership: [p('/guides')] },
];
const EMPTY = { bindings: [], ledger: [], acceptances: [] };
const idOf = (outcome, source, nativeId) => outcome.assigned.get(bindKey(source, nativeId))?.pageId;
const row = (page_id, path, owner = null, extra = {}) => ({ page_id, owner, native_id: owner ? page_id : null, state: owner ? 'published' : 'observed', path, live_path: path, preview_path: null, generation: 1, first_seen: 't', ...extra });
const binding = (source, native_id, page_id, basis = 'qualified') => ({ site: 'a', source, native_id, page_id, basis, created_at: 't' });

function bind(requests, state = EMPTY, sources = SOURCES) {
  return bindPageIds({ sources, requests: requests.map(([source, nativeId]) => ({ source, nativeId })), state: { ...EMPTY, ...state } });
}

test('namespaced ids always carry a hash of the JSON-encoded [source, native] pair', () => {
  const out = bind([['content', 'intro'], ['guides', 'intro'], ['docs', 'doc:Intro Page'], ['docs', 'intro']]);
  assert.equal(idOf(out, 'content', 'intro'), 'intro');
  assert.equal(out.assigned.get(bindKey('content', 'intro')).basis, 'primary');
  assert.match(idOf(out, 'guides', 'intro'), /^intro-[0-9a-f]{12}$/);
  assert.match(idOf(out, 'docs', 'intro'), /^intro-[0-9a-f]{12}$/);
  assert.notEqual(idOf(out, 'guides', 'intro'), idOf(out, 'docs', 'intro'));
  assert.match(idOf(out, 'docs', 'doc:Intro Page'), /^doc-intro-page-[0-9a-f]{12}$/);
  assert.equal(namespacedPageId('docs', 'intro'), idOf(out, 'docs', 'intro'));
  // No concatenation ambiguity: ("a-b", "c") and ("a", "b-c") differ.
  assert.notEqual(namespacedPageId('a-b', 'c'), namespacedPageId('a', 'b-c'));
  const long = namespacedPageId('src', 'x'.repeat(200));
  assert.ok(long.length <= 64 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(long), long);
});

test('the reviewer’s qualified-id case (qual.mjs): either order gives the same ids', () => {
  const sources = [{ id: 'docs', primary: false, ownership: [p('/docs')] }, { id: 'api-docs', primary: false, ownership: [p('/api')] }];
  const run = (first, second) => {
    let state = EMPTY;
    const out = {};
    for (const req of [first, second]) {
      const o = bindPageIds({ sources, requests: [req], state });
      for (const [key, r] of o.assigned) {
        const [source, native] = JSON.parse(key);
        out[source] = r.pageId;
        state = { ...state, bindings: [...state.bindings, binding(source, native, r.pageId)], ledger: [...state.ledger, row(r.pageId, null, source, { state: 'bound' })] };
      }
    }
    return out;
  };
  const a = { source: 'docs', nativeId: 'guide-api' };
  const b = { source: 'api-docs', nativeId: 'guide' };
  assert.deepEqual(run(a, b), run(b, a));
  assert.notEqual(run(a, b).docs, run(a, b)['api-docs']);
});

test('a collision is an error, never a fallback id', () => {
  const taken = namespacedPageId('guides', 'x');
  const out = bind([['guides', 'x']], { ledger: [row(taken, '/somewhere', 'docs')] });
  assert.equal(out.conflicts.length, 1);
  assert.equal(out.conflicts[0].code, 'SOURCE_ID_CONFLICT');
  assert.equal(idOf(out, 'guides', 'x'), undefined);
});

test('ledger ids: the theft case in both orders; unowned published ids need the primary or an explicit acceptance', () => {
  const ledger = [row('intro', '/intro')];
  const docsFirst = bind([['docs', 'intro']], { ledger });
  assert.match(idOf(docsFirst, 'docs', 'intro'), /^intro-[0-9a-f]{12}$/, 'docs does not own /intro, so it cannot take the live id');
  const together = bind([['content', 'intro'], ['docs', 'intro']], { ledger });
  assert.equal(idOf(together, 'content', 'intro'), 'intro');
  assert.equal(together.assigned.get(bindKey('content', 'intro')).basis, 'adopted-live');
  assert.equal(idOf(together, 'docs', 'intro'), idOf(docsFirst, 'docs', 'intro'));
  // A non-primary source at the published path: blocked until the operator accepts it.
  const guide = bind([['guides', 'guide']], { ledger: [row('guide', '/guides/guide')] });
  assert.equal(guide.conflicts[0].code, 'SOURCE_OWNERSHIP_UNACCEPTED');
  assert.match(guide.conflicts[0].message, /foliwake source adopt-pages guides/);
  const accepted = bind([['guides', 'guide']], { ledger: [row('guide', '/guides/guide')], acceptances: [{ page_id: 'guide', from_owner: null, to_source: 'guides', accepted_at: 't', accepted_by: 'cli' }] });
  assert.equal(idOf(accepted, 'guides', 'guide'), 'guide');
  assert.equal(accepted.assigned.get(bindKey('guides', 'guide')).basis, 'accepted');
  // The primary claiming a published id at another source's path: a conflict.
  assert.equal(bind([['content', 'guide']], { ledger: [row('guide', '/guides/guide')] }).conflicts[0].code, 'SOURCE_ID_CONFLICT');
  // An id owned by another source in the ledger (bound or published) is never taken.
  const owned = bind([['content', 'x'], ['guides', 'x']], { ledger: [row('x', '/docs/x', 'docs')] });
  assert.equal(owned.conflicts.find((c) => c.source === 'content').code, 'SOURCE_ID_CONFLICT');
  assert.match(idOf(owned, 'guides', 'x'), /^x-[0-9a-f]{12}$/);
});

test('existing bindings win forever', () => {
  const out = bind([['docs', 'gone']], { bindings: [binding('docs', 'gone', 'kept-id')], ledger: [row('kept-id', null, 'docs', { state: 'bound' })] });
  assert.equal(idOf(out, 'docs', 'gone'), 'kept-id');
  assert.equal(out.assigned.get(bindKey('docs', 'gone')).existing, true);
});

test('a page never takes a path another page id is published at', () => {
  const state = { ledger: [row('a', '/x'), row('b', '/y', 'docs', { live_path: null, preview_path: '/y' }), row('old', '/z', null, { live_path: null })] };
  assert.deepEqual(publishedPathClashes(state, [{ page_id: 'a', path: '/x' }, { page_id: 'new', path: '/z' }]), [], 'same id, or a path no longer published');
  assert.deepEqual(publishedPathClashes(state, [{ page_id: 'n', path: '/x' }, { page_id: 'm', path: '/y' }]).map((c) => [c.page_id, c.published]), [['n', 'a'], ['m', 'b']]);
});

test('bound sources: removing one or changing its plugin is refused; displayName is free', () => {
  const state = {
    bindings: [binding('docs', 'x', 'x-1')],
    sourceIds: [{ site: 'a', source: 'docs', plugin: 'fixture-pages', binding: 'pages:default', created_at: 't' }],
    ledger: [],
    acceptances: [],
    heads: [],
    retired: [],
    backfilledAt: 't',
  };
  assert.deepEqual(boundSourceProblems(state, [{ id: 'docs', plugin: 'fixture-pages' }]), []);
  assert.equal(boundSourceProblems(state, [{ id: 'documents', plugin: 'fixture-pages' }])[0].code, 'SOURCE_BOUND_ID_REMOVED');
  assert.match(boundSourceProblems(state, [])[0].message, /has 1 bound page\(s\).*Renaming a bound source is not supported/);
  assert.equal(boundSourceProblems(state, [{ id: 'docs', plugin: 'local-markdown' }])[0].code, 'SOURCE_BOUND_PLUGIN_CHANGED');
});

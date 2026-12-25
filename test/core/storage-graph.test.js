// `sites.storageGraph` in core: the grant and role table, what only the server's own CLI may raise, and the fixed
// texts of its refusals (no detail of the store or the server).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { ACTIONS, GRANT_ROLES, roleAllows } from '../../dist/core/permissions.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { SITE_ID, SR, copy, dataFile, makeSite, page, spied } from '../inspect/graph-site.js';
import { asRole, coreErrorOf, memberOf, operator } from './helpers.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'core-storage-graph-'));
after(() => rm(ROOT, { recursive: true, force: true }));

const store = createMemoryStore();
const PAGES = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`/p${i}`, page(`p${i}`, { bodyOf: i + 1 })]));
const { site } = await makeSite(store, ROOT, { releases: [PAGES] });
const details = [];

function runtimeOf(over = {}, privateValues = { words: [] }) {
  return {
    logDetail: (detail) => details.push(detail),
    sites: async () => [{ id: SITE_ID, org: 'acme', privateValues }],
    siteSettings: async () => ({ ...site, missingCredentials: [], ...over }),
    inspector: new StorageInspector({ storeOf: () => (over.store === undefined ? store : undefined) }),
  };
}

const ASK = { site: SITE_ID, pages: [{ path: '/p0' }] };
const codeOf = async (promise) => (await coreErrorOf(promise)).coreError.code;
const as = (grant, runtime = runtimeOf()) => createCaller(runtime, { grant }).sites;

test('admins of the organisation only, and the installation', async () => {
  assert.deepEqual(
    GRANT_ROLES.filter((role) => roleAllows(role, true, 'storage.inspect')),
    ['admin'],
  );
  assert.deepEqual(ACTIONS['storage.inspect'].roles, ['admin']);
  assert.equal((await as(memberOf('acme')).storageGraph(ASK)).nodes.length, 4);
  assert.equal((await as(operator).storageGraph(ASK)).site, SITE_ID);
  for (const role of ['developer', 'author', 'ci']) {
    assert.equal(await codeOf(as(asRole('acme', role, { live: true })).storageGraph(ASK)), 'ROLE_FORBIDS', role);
  }
  assert.equal(await codeOf(as(null).storageGraph(ASK)), 'UNAUTHORIZED');
  assert.equal(await codeOf(as(memberOf('other')).storageGraph(ASK)), 'FORBIDDEN');
  assert.equal(await codeOf(as(asRole('acme', 'admin', { sites: ['b'] })).storageGraph(ASK)), 'FORBIDDEN');
});

test('only the CLI on the server raises limits: a grant with installation authority does not', async () => {
  const pages = Object.values(PAGES).map((one) => ({ id: one.page_id }));
  const limits = { checks: 1000 };
  assert.equal(await codeOf(as(operator).storageGraph({ ...ASK, limits })), 'INSPECT_LIMIT');
  assert.equal(await codeOf(as(operator).storageGraph({ ...ASK, pages })), 'INSPECT_LIMIT');
  const local = createOperatorCaller(runtimeOf()).sites;
  const answer = await local.storageGraph({ ...ASK, pages, limits });
  assert.equal(answer.budget.limits.checks, 1000);
  assert.equal(answer.selectors.length, 8);
  assert.equal(await codeOf(local.storageGraph({ ...ASK, limits: { checks: 1_000_000 } })), 'INSPECT_LIMIT');
  assert.equal(await codeOf(local.storageGraph({ ...ASK, limits: { concurrency: 64 } })), 'INVALID_INPUT');
});

test('the input: page IDs and paths by their rules, one release of the live history only', async () => {
  const bad = [{ pages: [] }, { pages: [{ path: '../x' }] }, { pages: [{ id: 'A b' }] }, { at: 'latest' }];
  for (const over of bad) assert.equal(await codeOf(as(operator).storageGraph({ ...ASK, ...over })), 'INVALID_INPUT');
  const preview = { ...ASK, channel: 'preview', at: SR(1) };
  assert.equal(await codeOf(as(operator).storageGraph(preview)), 'INVALID_INPUT');
});

test('refusals have fixed texts; the detail stays in the server log', async () => {
  const unknown = await coreErrorOf(as(operator).storageGraph({ ...ASK, at: SR(99) }));
  assert.deepEqual([unknown.coreError.code, unknown.coreError.category], ['INSPECT_RELEASE_UNKNOWN', 'not_found']);
  const folder = { endpoint: 'file:///nowhere/at/all', bucket: 'secret-bucket' };
  const away = await coreErrorOf(as(operator, runtimeOf({ store: folder })).storageGraph(ASK));
  assert.equal(away.coreError.code, 'STORE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(away.coreError), /nowhere|secret-bucket/);
  assert.ok(details.some((detail) => detail.includes('STORE_UNAVAILABLE')));
  const none = await codeOf(as(operator, runtimeOf({ store: null })).storageGraph(ASK));
  assert.equal(none, 'SITE_HAS_NO_STORAGE');
});

// Invariant: every text of an answer passes core's own policy for private values, wherever it comes from and whether
// the answer is fresh or kept; IDs, page paths and storage keys stay what they are.
test('private words and folders are hidden in every text, fresh and kept', async () => {
  const word = 'hush-bucket';
  const [stateDir, root] = ['/srv/hush/state', '/srv/hush/source'];
  const said = (where) => `${where} ${word} ${stateDir}/x and /etc/hush.conf`;
  const files = (n, where) => ({ [`${root}/${where}-${word}.csv`]: dataFile(n, 'csv') });
  const pageWith = (id, n, where) =>
    page(id, { bodyOf: n, title: said(where), files: files(n + 100, where), media: [copy(n + 100, 'csv')] });
  const releases = [
    { '/kept': pageWith('kept', 1, 'before'), '/hush-bucket/gone': pageWith('gone', 2, 'gone') },
    { '/kept': pageWith('kept', 3, 'now') },
  ];
  const memory = createMemoryStore();
  const made = await makeSite(memory, path.join(ROOT, 'private'), { releases });
  const head = async (key) => ({ ...(await memory.head(key)), contentType: `text/csv; name=${word}` });
  const inspector = new StorageInspector({ storeOf: () => spied({ ...memory, head }).store });
  const privateValues = { words: [word], stateDir, roots: [root] };
  const runtime = { ...runtimeOf({ ...made.site }, privateValues), inspector };
  const ask = { site: SITE_ID, pages: [{ id: 'kept' }, { id: 'gone' }], diff: true };
  for (const cached of [false, true]) {
    const answer = await as(memberOf('acme'), runtime).storageGraph(ask);
    assert.equal(answer.cached, cached);
    const labels = answer.nodes.filter((node) => node.kind === 'page').map((node) => node.label);
    assert.deepEqual(labels, ['now <hidden> <path> and <path>', 'gone <hidden> <path> and <path>']);
    assert.equal(answer.nodes.find((node) => node.id === 'page:gone').path, '/hush-bucket/gone', 'a page path stays');
    const texts = [...answer.nodes, ...answer.diff.baseNodes].map(({ path: _path, ...node }) => node);
    assert.ok(
      answer.diff.baseNodes.some((node) => node.names),
      'removed files are named too',
    );
    assert.ok(texts.some((node) => node.contentType === 'text/csv; name=<hidden>'));
    assert.doesNotMatch(JSON.stringify(texts), /hush/);
  }
  const local = { ...runtime, answersStayLocal: true };
  const [shown] = (await as(memberOf('acme'), local).storageGraph(ask)).nodes;
  assert.equal(shown.label, 'now <hidden> /srv/hush/state/x and /etc/hush.conf', 'on this computer paths stay');
});

// A site with a state database of old operations, for the tests of `foliwake operation gc`. The tables are the
// engine's own; the rows are written by hand, so that a test decides about state, kind, age and body.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openBranchDatabase } from '../../dist/branches/db.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { createSchema } from '../../dist/publish/db-schema.js';
import { loadProjectConfig } from '../../dist/sites/config.js';

export const NOW = new Date('2026-06-30T12:00:00.000Z');
export const daysAgo = (days) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

function siteEntry(id) {
  return {
    id,
    code: { root: './code', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-${id}` },
    stateDir: `./state/${id}`,
    liveHosts: [`${id}.localhost`],
    previewBaseHost: `preview.${id}.localhost`,
  };
}

/** `foliwake.config.json` in `dir` with these sites; the resolved sites by ID. */
export async function project(dir, ids = ['docs']) {
  const file = path.join(dir, 'foliwake.config.json');
  writeFileSync(file, JSON.stringify({ version: 1, sites: ids.map(siteEntry) }));
  const { sites } = await loadProjectConfig({ file, env: {} });
  return { file, sites };
}

export function bind(site, record = {}) {
  const own = { schema: 'site-state-binding/1', site: site.id, storage_target: site.storageTarget };
  mkdirSync(site.stateDir, { recursive: true });
  const text = JSON.stringify({ ...own, created_at: daysAgo(400), adopted: false, ...record });
  writeFileSync(path.join(site.stateDir, 'site-binding.json'), text);
}

/** The state database with every table of the engine, and the binding of the site. */
export async function makeState(site) {
  bind(site);
  (await openOperationTable(site.dbPath)).close();
  openBranchDatabase(site.dbPath).close();
  const db = new DatabaseSync(site.dbPath);
  createSchema(db);
  return db;
}

const pages = (count) =>
  Array.from({ length: count }, (_, i) => ({
    page_id: `page-${i}`,
    path: `/page-${i}`,
    entry: { title: 'Ä'.repeat(9) },
  }));

/** The ID of the release that `intentOf` names for a generation. */
const releaseId = (generation) => `sr_${String(generation).padStart(32, '0')}`;

export function intentOf({ channel = 'preview', generation = 1, count = 20, ...fields } = {}) {
  const target = generation === null ? null : { generation, site_release: releaseId(generation) };
  const kept = { channel, pages: ['page-0'], retained: [{ page_id: 'page-1' }], target };
  return { ...kept, selected: [], snapshot: pages(count), ...fields };
}

export function addIntent(db, { id, kind = 'preview', state = 'done', days = 100, intent = intentOf(), at }) {
  const body = typeof intent === 'string' ? intent : JSON.stringify(intent);
  const time = at ?? daysAgo(days);
  db.prepare(
    'INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, kind, state, body, time, time);
}

const items = (count) =>
  Array.from({ length: count }, (_, i) => ({ native_id: `item-${i}`, page_id: `page-${i}`, path: `/page-${i}` }));

export function syncResult({ count = 20, ...fields } = {}) {
  const scope = { mode: 'scoped', requested: null, listed: count, read: [], retained: items(count).map((i) => i.path) };
  return { results: [{ source: 'content', status: 'ok', items: items(count), scope, diagnostics: [], ...fields }] };
}

const CORE_ROW = `INSERT INTO core_operations
  (id, kind, org, site, state, delivery, result, input, principal, request_hash, lease_until, started_at, finished_at)
  VALUES (?, ?, 'default', ?, ?, ?, ?, '{}', 'operator:test', 'hash', 0, ?, ?)`;

export function addCore(db, { id, kind = 'sync', site = 'docs', state = 'succeeded', days = 100, ...more }) {
  const { delivery = null, result = kind === 'sync' ? syncResult() : null, finishedAt = daysAgo(days) } = more;
  const text = (value) => (value === null || typeof value === 'string' ? value : JSON.stringify(value));
  db.prepare(CORE_ROW).run(id, kind, site, state, text(delivery), text(result), daysAgo(days), finishedAt);
}

export function addLink(db, operation, ref, kind = 'intent') {
  db.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(operation, kind, ref);
}

export function addRefresh(db, operation, state = 'pending') {
  db.prepare(
    "INSERT INTO invalidations (operation_id, phase, urls, all_html, due_at, state) VALUES (?, 'final', '[]', 0, 0, ?)",
  ).run(operation, state);
}

export function addBranchOperation(db, { id, kind = 'branch_select', state = 'done', intent = '{}' }) {
  const at = daysAgo(100);
  db.prepare(
    `INSERT INTO branch_operations (operation_id, kind, branch, label, state, intent, created_at, updated_at)
     VALUES (?, ?, 'b', 'b', ?, ?, ?, ?)`,
  ).run(id, kind, state, intent, at, at);
}

/** Old syncs of about 2 MB and old previews of about 700 KB until the bodies have `megabytes`; how many of each. */
export function fillLarge(db, megabytes) {
  const result = JSON.stringify(syncResult({ count: 17_000 }));
  const made = { syncs: 0, previews: 0 };
  let bytes = 0;
  db.exec('BEGIN');
  while (bytes < megabytes * 1024 ** 2) {
    const intent = JSON.stringify(intentOf({ generation: made.previews + 1, count: 8_000 }));
    addCore(db, { id: `co_${made.syncs++}`, days: 400, result });
    addIntent(db, { id: `op_${made.previews++}`, days: 400, intent });
    bytes += Buffer.byteLength(result) + Buffer.byteLength(intent);
  }
  db.exec('COMMIT');
  return made;
}

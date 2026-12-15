// Runs INSIDE the pinned image, in a throwaway container on the bench's data volume, with the service
// stopped: `node /app/bench-walk.mjs <site>`. It walks the live chain from refs/live.json back to its first
// release with the image's own store and record readers, and prints one JSON object: achieved depth,
// releases per operation kind, pages in the head, distinct media keys ever listed on the chain, the preview
// reference, every unfinished writer stored in its databases, and the sizes of the store and of every
// database under /data. Read-only by intent: it only
// reads records (opening the SQLite store may create its WAL files, as any reader does).
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

const DATA = '/data';
const STORE_FILE = 'foliwake-store.sqlite';

/** Every file under `dir` whose name ends in `.sqlite` or `.db`, with its size (WAL files included). */
function databases(dir, found = []) {
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    const info = statSync(file);
    if (info.isDirectory()) databases(file, found);
    else if (/\.(sqlite|db)(-wal|-shm)?$/.test(name)) found.push({ file: path.relative(DATA, file), bytes: info.size });
  }
  return found;
}

function storeRoots() {
  return databases(DATA)
    .filter((entry) => path.basename(entry.file) === STORE_FILE)
    .map((entry) => path.join(DATA, path.dirname(entry.file)));
}

function storeSize(root) {
  const db = new DatabaseSync(path.join(root, STORE_FILE), { readOnly: true });
  try {
    return db.prepare('SELECT count(*) AS objects, coalesce(sum(length(bytes)), 0) AS bytes FROM objects').get();
  } finally {
    db.close();
  }
}

const PUBLISHER_TERMINAL = "('done', 'failed', 'conflict', 'superseded', 'noop')";
const WRITER_QUERIES = {
  coreUnfinished: {
    table: 'core_operations',
    sql: "SELECT count(*) AS n FROM core_operations WHERE state IN ('queued', 'running', 'unknown')",
  },
  coreDeliveryPending: {
    table: 'core_operations',
    sql: "SELECT count(*) AS n FROM core_operations WHERE json_extract(delivery, '$.state') = 'pending'",
  },
  publisherUnfinished: {
    table: 'operations',
    sql: `SELECT count(*) AS n FROM operations WHERE state NOT IN ${PUBLISHER_TERMINAL}`,
  },
  invalidationsPending: {
    table: 'invalidations',
    sql: "SELECT count(*) AS n FROM invalidations WHERE state = 'pending'",
  },
};

function hasTable(db, table) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

/**
 * Unfinished writers stored anywhere in the installation, over EVERY row (not a page of recent ones): core
 * operations queued, running or unknown, or with delivery pending; publisher operations not in a terminal
 * state; pending invalidations.
 */
function writers() {
  const totals = Object.fromEntries(Object.keys(WRITER_QUERIES).map((name) => [name, 0]));
  for (const { file } of databases(DATA).filter((entry) => /\.(sqlite|db)$/.test(entry.file))) {
    const db = new DatabaseSync(path.join(DATA, file), { readOnly: true });
    try {
      for (const [name, { table, sql }] of Object.entries(WRITER_QUERIES)) {
        if (hasTable(db, table)) totals[name] += db.prepare(sql).get().n;
      }
    } finally {
      db.close();
    }
  }
  return totals;
}

async function record(read) {
  const answer = await read();
  if (answer.status !== 'ok') throw new Error(`${answer.key}: ${answer.status}`);
  return answer.value;
}

/** The chain from `ref` back to its first release, newest first, with each content release's media. */
async function walkChain(reader, channel) {
  const ref = await reader.readRefRecord(channel);
  if (ref.status === 'missing') return null;
  const kinds = {};
  const media = new Set();
  const seen = new Set();
  let head = null;
  let id = ref.value.site_release;
  while (id) {
    if (seen.has(id)) throw new Error(`cycle at ${id}`);
    seen.add(id);
    const release = await record(() => reader.readSiteReleaseRecord(channel, id));
    kinds[release.operation.kind] = (kinds[release.operation.kind] ?? 0) + 1;
    const content = await record(() => reader.readContentReleaseRecord(channel, release.content_release));
    for (const entry of Object.values(content.entries)) for (const key of entry.media) media.add(key);
    head ??= { siteRelease: id, contentRelease: release.content_release, pages: Object.keys(content.entries).length };
    id = release.parent;
  }
  return { ref: ref.value, depth: seen.size, kinds, head, mediaEver: media.size };
}

async function main() {
  const roots = storeRoots();
  if (roots.length !== 1) throw new Error(`expected one site store under ${DATA}, found ${roots.length}`);
  const store = createFilesystemStore({ root: roots[0] });
  const reader = createRawReader(store);
  const live = await walkChain(reader, 'live');
  const previewRef = await reader.readRefRecord('preview');
  const preview = previewRef.status === 'ok' ? previewRef.value : null;
  store.close?.();
  const facts = { store: { root: path.relative(DATA, roots[0]), ...storeSize(roots[0]) }, live, preview };
  console.log(JSON.stringify({ ...facts, writers: writers(), databases: databases(DATA) }));
}

await main();

// A server's data folder with one published site and an instance's settings folder beside it, for the tests of
// `data backup --instance`, `data restore --settings` and `data compare`. Made with the engine's own first start, site
// store, state tables and local storage; the records of publications are written by hand.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { AccountStore } from '../../dist/accounts/store.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { createSchema } from '../../dist/publish/db-schema.js';
import { prepareDataDir } from '../../dist/server/one-port/first-start.js';
import { serverSettings } from '../../dist/server/one-port/settings.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';

export const SITE = 'mytest';
export const STATE = `state/${SITE}/publisher.sqlite`;
export const ACCOUNTS = '.foliwake.config.json.auth/accounts.sqlite';
/** In `.env`, and so allowed in the archive, but nowhere else. */
export const SECRET = 'obviously-fake-secret-0123456789';

export const releaseId = (n) => `sr_${String(n).padStart(32, '0')}`;

/** A row of the publisher: a commit of release `n` on the channel. */
export function recordCommit(db, channel, n, state = 'done') {
  const kind = channel === 'preview' ? 'preview' : 'content_publish';
  const intent = JSON.stringify({ channel, target: { site_release: releaseId(n), generation: n } });
  const at = `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`;
  db.prepare(
    'INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(`op_${channel}_${n}`, kind, state, intent, at, at);
}

/** What a channel of the site's local storage names. */
export async function putRef(data, channel, n) {
  const store = createFilesystemStore({ root: path.join(data, 'storage', SITE) });
  try {
    const key = `refs/${channel}.json`;
    const body = Buffer.from(JSON.stringify({ site_release: releaseId(n), generation: n }));
    const now = await store.get(key);
    if (now.status === 'ok') await store.putIfMatch(key, body, now.token);
    else await store.putCreateOnly(key, body);
  } finally {
    store.close();
  }
}

function siteEntry(data, id, storage) {
  return {
    id,
    code: { root: `./sites/${id}`, repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
    storage: storage ?? { endpoint: `file://${data}/storage`, bucket: id },
    stateDir: `./state/${id}`,
    liveHosts: [`${id}.localhost`],
    previewBaseHost: `preview.${id}.localhost`,
  };
}

/** One entry in the server's site store, as sites.create registers it. `storage`: null is a local one. */
export async function registerSite(data, id = SITE, storage = null) {
  const accounts = new AccountStore(path.join(data, ACCOUNTS));
  accounts.ensureOrganization('default', 'Default');
  accounts.close();
  const store = new SqliteSiteStore(path.join(data, ACCOUNTS));
  try {
    const { revision } = await store.list();
    const write = { id, entry: siteEntry(data, id, storage), expect: { absent: true } };
    const options = { basedOn: revision, actor: 'test', action: 'create', unchanged: () => true };
    const written = await store.write([write], options);
    if (!written.ok) throw new Error(JSON.stringify(written));
  } finally {
    store.close();
  }
}

async function makeState(data) {
  const file = path.join(data, STATE);
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  createSchema(db);
  recordCommit(db, 'live', 1);
  recordCommit(db, 'live', 2);
  recordCommit(db, 'live', 3, 'failed');
  recordCommit(db, 'preview', 4);
  db.close();
  (await openOperationTable(file)).close();
}

/** The folder of an instance's settings, readable by everyone, as an editor may leave it. */
export function settingsFolder(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, '.env'), `FOLIWAKE_STORAGE_SECRET_ACCESS_KEY=${SECRET}\n`);
  writeFileSync(path.join(dir, 'compose.yaml'), 'name: mytest\n');
  chmodSync(path.join(dir, '.env'), 0o644);
  return dir;
}

/** `{ data, instance }`: both folders, below a new folder in `tmp`. */
export async function instanceFolder(tmp) {
  const root = mkdtempSync(path.join(tmp, 'instance-'));
  const data = path.join(root, 'data');
  await prepareDataDir(serverSettings({}, { dataDir: data }), {});
  await registerSite(data);
  await makeState(data);
  mkdirSync(path.join(data, 'storage'), { mode: 0o700 });
  await putRef(data, 'live', 2);
  await putRef(data, 'preview', 4);
  return { data, instance: settingsFolder(path.join(root, 'settings')) };
}

/**
 * Runs `work` with a `tar` that runs a script of Node first when it packs (`round`: which time it is), then the real
 * one: a write by another process in the middle of a copy.
 */
export async function whileCopying(tmp, script, work) {
  const bin = mkdtempSync(path.join(tmp, 'bin-'));
  const real = execFileSync('/bin/sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
  const count = path.join(bin, 'count');
  const module = path.join(bin, 'write.mjs');
  writeFileSync(module, `const round = Number(process.argv[2]);\n${script}\n`);
  const lines = [
    '#!/bin/sh',
    'case "$1" in -c*)',
    `  round=$(( $(cat '${count}' 2>/dev/null || echo 0) + 1 )); echo $round > '${count}'`,
    `  '${process.execPath}' --no-warnings '${module}' $round || exit 9;;`,
    'esac',
    `exec '${real}' "$@"`,
  ];
  writeFileSync(path.join(bin, 'tar'), `${lines.join('\n')}\n`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    return await work();
  } finally {
    process.env.PATH = PATH;
  }
}

/**
 * A server's connection to a database, open in a process of its own: its commits stay in the WAL. In this process, the
 * backup's look at the file would drop the locks of the connection, which never happens between two processes.
 */
export async function openInServer(file) {
  const script = `const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec('PRAGMA wal_autocheckpoint = 0');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    console.log('open');
    setInterval(() => db, 1000);`;
  const child = spawn(process.execPath, ['--no-warnings', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  return { close: () => child.kill('SIGKILL') };
}

/** A clock whose pauses take no time and are remembered; each reading of it may also move it on. */
export function fakeClock({ start = Date.now(), perPause = 0 } = {}) {
  let ms = start;
  const pauses = [];
  return {
    pauses,
    now: () => new Date(ms),
    pause: async (duration) => {
      pauses.push(duration);
      ms += duration + perPause;
    },
  };
}

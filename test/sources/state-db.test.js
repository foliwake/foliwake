// The sources status readers wait a bounded
// time for a busy state database instead of failing with "database is
// locked", and they open it read-only — no creation, no migration, no write.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { EMPTY_IDENTITY, readIdentityFile } from '../../dist/sources/identity.js';
import { readLatestAttempts } from '../../dist/sources/attempts.js';
import { staleSources } from '../../dist/sources/snapshots.js';
import { STATE_BUSY_TIMEOUT_MS, openStateReadOnly } from '../../dist/sources/state-db.js';
import { NO_PUBLISHED, installPlugins, makeSite, registryOf, removeDir, tempDir, writeFixturePages } from './helpers.js';

const TOKEN = 'state-db-token';
let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('state-db-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(() => Promise.all([deployment, ...dirs].map(removeDir)));

async function syncedSite() {
  const dir = await tempDir('state-db');
  dirs.push(dir);
  await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, items: [{ nativeId: 'a', path: '/docs/a', title: 'A', body: 'A.' }] });
  const site = makeSite({ dir, sources: [{ id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'DOCS_TOKEN' } }], registry });
  const result = await syncSource(site, 'docs', { registry, env: { DOCS_TOKEN: TOKEN }, publishedPages: NO_PUBLISHED });
  assert.equal(result.status, 'selected');
  return site;
}

const digest = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

async function schemaOf(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all().map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

/** A second process that holds an exclusive lock on the database for `holdMs`, then releases it. */
function holdLock(dbPath, holdMs) {
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS lock_probe (x); INSERT INTO lock_probe VALUES (1);');
    process.stdout.write('locked\\n');
    setTimeout(() => { db.exec('COMMIT'); db.close(); process.stdout.write('released\\n'); }, Number(process.argv[2]));
  `;
  const child = spawn(process.execPath, ['--no-warnings', '-e', script, dbPath, String(holdMs)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = [];
  const locked = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      lines.push(...String(chunk).split('\n').filter(Boolean));
      if (lines.includes('locked')) resolve();
    });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`lock holder exited with ${code}`))));
  });
  const done = new Promise((resolve, reject) => child.on('exit', (code) => (code === 0 ? resolve(lines) : reject(new Error(`lock holder exited with ${code}`)))));
  return { locked, done };
}

describe('state database readers', () => {
  test('the busy timeout is bounded', () => {
    assert.ok(STATE_BUSY_TIMEOUT_MS > 0 && STATE_BUSY_TIMEOUT_MS <= 30000);
  });

  test('a missing database is never created by a reader', async () => {
    const dir = await tempDir('state-db-missing');
    dirs.push(dir);
    const stateDir = path.join(dir, 'state');
    await mkdir(stateDir);
    const dbPath = path.join(stateDir, 'publisher.sqlite');
    assert.equal(await openStateReadOnly(dbPath), null);
    assert.deepEqual(await readIdentityFile(dbPath, 'test'), EMPTY_IDENTITY);
    assert.equal((await readLatestAttempts(dbPath, 'test')).size, 0);
    assert.deepEqual(await readdir(stateDir), []);
    assert.equal(existsSync(dbPath), false);
  });

  test('a reader never creates tables or writes the database file', async () => {
    const dir = await tempDir('state-db-empty');
    dirs.push(dir);
    const dbPath = path.join(dir, 'publisher.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const seed = new DatabaseSync(dbPath);
    seed.exec('CREATE TABLE unrelated (x)');
    seed.close();
    const schema = await schemaOf(dbPath);
    const bytes = await digest(dbPath);
    assert.deepEqual(await readIdentityFile(dbPath, 'test'), EMPTY_IDENTITY);
    assert.equal((await readLatestAttempts(dbPath, 'test')).size, 0);
    assert.deepEqual(await schemaOf(dbPath), schema);
    assert.equal(await digest(dbPath), bytes);

    const site = await syncedSite();
    const before = await schemaOf(site.dbPath);
    const beforeBytes = await digest(site.dbPath);
    assert.ok((await readIdentityFile(site.dbPath, site.id)).bindings.length > 0);
    assert.equal((await readLatestAttempts(site.dbPath, site.id)).get('docs').latest.status, 'selected');
    await staleSources(site);
    assert.deepEqual(await schemaOf(site.dbPath), before);
    assert.equal(await digest(site.dbPath), beforeBytes);
  });

  test('a read-only connection refuses writes', async () => {
    const site = await syncedSite();
    const db = await openStateReadOnly(site.dbPath);
    try {
      assert.throws(() => db.exec('CREATE TABLE sneaky (x)'), /readonly|read-only/i);
    } finally {
      db.close();
    }
  });

  test('a reader waits for a concurrent writer instead of failing with "database is locked"', async () => {
    const site = await syncedSite();
    const holder = holdLock(site.dbPath, 1200);
    await holder.locked;
    // Control: without the busy timeout the same read fails at once.
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(site.dbPath, { readOnly: true });
    try {
      assert.throws(() => raw.prepare('SELECT COUNT(*) FROM sqlite_master').get(), /database is locked/);
    } finally {
      raw.close();
    }
    const started = Date.now();
    const [identity, attempts] = [await readIdentityFile(site.dbPath, site.id), await readLatestAttempts(site.dbPath, site.id)];
    assert.ok(Date.now() - started >= 500, 'the reader waited for the lock');
    assert.ok(identity.bindings.length > 0);
    assert.equal(attempts.get('docs').latest.status, 'selected');
    assert.deepEqual(await holder.done, ['locked', 'released']);
  });

  test('concurrent sync writers and readers never surface "database is locked"', async () => {
    const site = await syncedSite();
    const file = path.join(path.dirname(site.stateDir), 'up', 'pages.json');
    const errors = [];
    let stop = false;
    const reader = (async () => {
      while (!stop) {
        try {
          await readIdentityFile(site.dbPath, site.id);
          await readLatestAttempts(site.dbPath, site.id);
        } catch (error) {
          errors.push(error);
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    for (let i = 2; i <= 6; i += 1) {
      await writeFile(file, JSON.stringify({ revision: `r${i}`, token: TOKEN, items: [{ nativeId: 'a', path: '/docs/a', title: 'A', body: `A${i}.` }] }));
      const result = await syncSource(site, 'docs', { registry, env: { DOCS_TOKEN: TOKEN }, publishedPages: NO_PUBLISHED });
      assert.equal(result.status, 'selected');
    }
    stop = true;
    await reader;
    assert.deepEqual(errors.map(String), []);
  });
});

// The dashboard keeps answering while another process writes the sign-in database.
//
// Seen as an intermittent `500 (/api/sites/a/operations)` in test/acceptance/phase-5d.test.js (AC7):
// the test process issued a sign-in link (a write to `.<config>.auth/auth.sqlite`) while an open
// dashboard polled its operations, and the admin's session check met that lock at once
// ("Failed to get session"). `foliwake account link` next to a running admin does the same.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { folderSite, signIn, startAdmin, tempProject, writeConfig } from './helpers.js';

const cleanups = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

/** Another process holding the write lock of `file` for `ms`; resolves once it holds it, with its exit. */
async function holdWriteLock(file, ms) {
  const script = `
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec('BEGIN EXCLUSIVE');
    db.prepare("UPDATE verification SET value = value WHERE id = 'none'").run();
    console.log('locked');
    setTimeout(() => { db.exec('COMMIT'); db.close(); }, ${ms});
  `;
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('locked') && resolve());
    child.once('exit', (code) => reject(new Error(`the lock holder exited with ${code}`)));
  });
  return { exited };
}

test('a session check while another process writes the sign-in database answers, not 500', async () => {
  const { dir, file } = await tempProject(['a']);
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeConfig(file, { version: 1, sites: [folderSite('a')] });
  const admin = await startAdmin(file);
  cleanups.push(() => admin.stop());
  const client = await signIn(admin);

  const { exited } = await holdWriteLock(path.join(dir, '.foliwake.config.json.auth', 'auth.sqlite'), 400);
  const polled = await client.get('/api/sites/a/operations');
  assert.equal(await exited, 0);
  assert.equal(polled.status, 200, `${polled.text}\n${admin.stderr}`);
  assert.deepEqual(polled.json, { operations: [] });
  assert.doesNotMatch(admin.stderr, / failed: /, 'the admin reported no failed request');
});

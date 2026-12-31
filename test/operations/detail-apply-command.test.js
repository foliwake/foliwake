// `foliwake operation gc --apply` as a person runs it: what it says before and after, who can say yes, and what a
// script gets.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { appliedLines } from '../../dist/cli/render/operation-gc.js';
import { createStateLock } from '../../dist/shared/state-lock.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import {
  DUE,
  dueHistory,
  filledSite,
  operationRows,
  records,
  removedIds,
  setKeepDays,
  withDatabase,
} from './detail-apply-site.js';
import { addCore, bind, syncResult } from './detail-removal-site.js';

const T = { timeout: 120_000 };
const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-detail-command-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const env = { ...process.env, NODE_NO_WARNINGS: '1', NO_COLOR: '1' };
const commandOf = (file, args) => [CLI, 'operation', 'gc', '--config', file, ...args];

function gc(file, ...args) {
  return spawnSync(process.execPath, commandOf(file, args), { encoding: 'utf8', timeout: 60_000, env });
}

/** The operations that are due at the time of this computer; the newest releases always stay. */
const isAlwaysDue = (site) => DUE.every((id) => removedIds(site).includes(id));

describe('without somebody to ask', T, () => {
  test('it refuses, says what to do, and changes nothing', async () => {
    const { file, site } = await filledSite(tmp);
    for (const args of [[], ['--json']]) {
      const { status, stdout, stderr } = gc(file, '--site', 'docs', '--apply', ...args);
      assert.equal(status, 2, stdout + stderr);
      assert.match(stderr, /look at the report without --apply, then add --yes/);
    }
    assert.deepEqual(records(site), { approvals: [], runs: [] });
  });

  test('--apply needs --site, and --yes needs --apply', async () => {
    const { file } = await filledSite(tmp);
    for (const args of [
      ['--apply', '--yes'],
      ['--site', 'docs', '--yes'],
    ]) {
      const { status, stderr } = gc(file, ...args);
      assert.equal(status, 2, stderr);
      assert.match(stderr, /must be provided when using/);
    }
  });

  test('an empty --site names no site, although the configuration has only one', async () => {
    const { file, site } = await filledSite(tmp);
    for (const empty of [['--site='], ['--site', ''], ['--site', ' ']]) {
      for (const more of [[], ['--apply', '--yes'], ['--apply', '--yes', '--json']]) {
        const { status, stdout, stderr } = gc(file, ...empty, ...more);
        assert.equal(status, 2, stdout + stderr);
        assert.match(stderr, /^--site is empty: name the site\.$/m);
        if (!more.includes('--json')) assert.equal(stdout, '');
        else assert.deepEqual(Object.keys(JSON.parse(stdout || '{"error":null}')), ['error']);
      }
    }
    assert.deepEqual(records(site), { approvals: [], runs: [] });
    assert.deepEqual(removedIds(site), []);
  });

  test('an empty --config names none, although the environment and the folder have one', async () => {
    const { dir, file, site } = await filledSite(tmp);
    const options = { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, FOLIWAKE_CONFIG: file } };
    for (const empty of [['--config='], ['--config', ''], ['--config', ' ']]) {
      const args = [CLI, 'operation', 'gc', ...empty, '--site', 'docs', '--apply', '--yes'];
      const { status, stdout, stderr } = spawnSync(process.execPath, args, options);
      assert.equal(status, 2, stdout + stderr);
      assert.match(stderr, /^--config is empty: name the configuration file\.$/m);
      assert.equal(stdout, '');
    }
    assert.deepEqual(records(site), { approvals: [], runs: [] });
    assert.deepEqual(removedIds(site), []);
  });

  test('--yes: the numbers, the cut-off and the backup first, then what was removed; and again', async () => {
    const { file, site } = await filledSite(tmp);
    const { status, stdout, stderr } = gc(file, '--site', 'docs', '--apply', '--yes');
    assert.equal(status, 0, stderr);
    const parts = [
      /keepDays 90 \(the default\); not approved yet\./,
      /With 90 days: \d+ previews \(0\.0 MB\)/,
      /The time of this computer is 2\d{3}-.* the lists of operations\nof site docs that ended before 2.* go: \d+ op/,
      /No others go in this run\./,
      /THIS CANNOT BE UNDONE\. Make a backup first: `foliwake docker backup`/,
      /A yes also approves 90 days as the shortest time for this site: later the server may remove such/,
      /That holds until somebody approves another time for the site, also after a storage reset\. A restored backup/,
      /Approved for this site: 90 days, as the shortest time\./,
      /Removed the lists of \d+ previews, 1 publication, \d syncs: 0\.0 MB\.\nDatabase: .* free inside for new rows\./,
    ];
    let from = 0;
    for (const part of parts) {
      const found = part.exec(stdout.slice(from));
      assert.ok(found, `${part} in its place in:\n${stdout}`);
      from += found.index;
    }
    assert.ok(isAlwaysDue(site));
    const report = gc(file).stdout;
    assert.match(report, /90 days approved by operator:cli on 2/);
    assert.match(report, /Last cleaning: .*; ended: done\./);
    const again = gc(file, '--site', 'docs', '--apply', '--yes');
    assert.match(again.stdout, /Removed the lists of 0 previews, 0 publications, 0 syncs/);
  });

  test('--json --yes: the report before, the result and the sizes after', async () => {
    const { file, site } = await filledSite(tmp, (db) => {
      dueHistory(db);
      addCore(db, { id: 'co_large', result: syncResult({ count: 5_000 }) });
    });
    const { status, stdout, stderr } = gc(file, '--site', 'docs', '--apply', '--yes', '--json');
    assert.equal(status, 0, stderr);
    const { dryRun, sites, cleaning, database } = JSON.parse(stdout);
    assert.deepEqual([dryRun, sites.length, cleaning.ended, cleaning.approved], [false, 1, 'done', 90]);
    const { previews, publications, syncs } = cleaning.removed;
    assert.equal(previews + publications + syncs, removedIds(site).length);
    assert.ok(database.reusableBytes > sites[0].database.reusableBytes);
  });

  test('a blocked site: nothing is approved or removed, and the exit code says so', async () => {
    const { file, site } = await filledSite(tmp, (db) => {
      dueHistory(db);
      addCore(db, { id: 'co_x', kind: 'publish', state: 'unknown', finishedAt: null });
    });
    const text = gc(file, '--site', 'docs', '--apply', '--yes');
    assert.equal(text.status, 1);
    assert.match(text.stdout, /BLOCKED[\s\S]*"co_x"[\s\S]*Nothing was approved or removed: the site is blocked\./);
    const json = gc(file, '--site', 'docs', '--apply', '--yes', '--json');
    assert.equal(json.status, 1);
    assert.equal(JSON.parse(json.stdout).cleaning, null);
    assert.deepEqual(records(site), { approvals: [], runs: [] });
    assert.deepEqual(removedIds(site), []);
  });

  test('"forever" is approved; a shorter setting afterwards is not covered by it, and the report says so', async () => {
    const { file, site } = await filledSite(tmp);
    setKeepDays(file, 'forever');
    const { status, stdout, stderr } = gc(file, '--site', 'docs', '--apply', '--yes');
    assert.equal(status, 0, stderr);
    assert.match(stdout, /A yes approves "forever" for site docs: nothing is removed now, and the server will not/);
    assert.match(stdout, /Approved for this site: "forever"\. Nothing was removed\./);
    assert.deepEqual(removedIds(site), []);
    setKeepDays(file, 90);
    assert.match(gc(file).stdout, /"forever" approved by .*, which does not allow this setting\./);
  });
});

/** A site whose storage is a folder, locked by a process of another computer, as a restored backup can be. */
async function lockedSite() {
  const { file, site } = await filledSite(tmp);
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const storage = mkdtempSync(path.join(tmp, 'storage-'));
  config.sites[0].storage = { endpoint: `file://${storage}`, bucket: 'example' };
  writeFileSync(file, JSON.stringify(config));
  const { sites } = await loadProjectConfig({ file, env: {} });
  const stored = sites.get('docs');
  bind(stored);
  const db = new DatabaseSync(site.dbPath);
  try {
    createStateLock(db);
    db.exec(`INSERT INTO state_lock (id, owner, pid, host, command, acquired_at)
      VALUES (1, 'x', 1, 'the-old-computer', 'publish', '2026-06-30T00:00:00.000Z')`);
  } finally {
    db.close();
  }
  const isLocked = () => withDatabase(stored, (one) => one.prepare('SELECT 1 FROM state_lock').get() !== undefined);
  return { file, site: stored, isLocked };
}

describe('a lock of another host name', T, () => {
  const removed = { previews: 0, publications: 0, syncs: 0, bytes: 0, batches: 0 };
  const refused = { approved: null, ended: 'busy', reason: 'it is locked', blocked: null, removed };
  const LOCKED = { ...refused, isLockForeign: true };

  test('the command that frees the site names this configuration, not the default, and its risk is told', async () => {
    const [locked, other] = [await lockedSite(), await lockedSite()];
    const config = { file: locked.file, isNamed: true };
    const text = appliedLines(LOCKED, { site: 'docs', database: null, config }).join('\n');
    assert.match(text, /ONLY when that process is surely gone.*[^]*can bring a publication LIVE/);
    const [, words] = /^ +foliwake (operation recover --break-lock .*)$/m.exec(text);
    const options = { encoding: 'utf8', timeout: 60_000, env: { ...env, FOLIWAKE_CONFIG: other.file } };
    const { stdout, stderr } = spawnSync(process.execPath, [CLI, ...words.split(' ')], options);
    assert.match(stdout, /Removed the state lock of pid 1 on the-old-computer/, stderr);
    assert.deepEqual([locked.isLocked(), other.isLocked()], [false, true]);
    assert.equal(gc(locked.file, '--site', 'docs', '--apply', '--yes').status, 0);
    assert.ok(isAlwaysDue(locked.site));
  });

  test('no command for a configuration that was found in the folder', () => {
    const config = { file: '/srv/foliwake.config.json', isNamed: false };
    const text = appliedLines(LOCKED, { site: 'docs', database: null, config }).join('\n');
    assert.match(text, /Look at\s+\/srv\/foliwake\.config\.json first; then run `operation recover --break-lock`/);
    assert.doesNotMatch(text, /--config/);
  });
});

// Python's pseudo-terminal, which Linux and macOS both have: the command sees a person at a terminal.
const TERMINAL = `
import os, pty, sys
status = pty.spawn(sys.argv[1:])
sys.exit(os.waitstatus_to_exitcode(status))`;

/** Runs the command in a terminal, and types `keys` when it asks `question`. `report`: a file for what goes to stdout. */
async function answered(file, keys, report = null, question = 'as the shortest time?') {
  const target = report === null ? '' : ` > '${report}'`;
  const inWindow = ['/bin/sh', '-c', `stty cols 200 rows 50 && exec "$@"${target}`, 'sh', process.execPath];
  const args = ['-c', TERMINAL, ...inWindow, ...commandOf(file, ['--site', 'docs', '--apply'])];
  const options = { stdio: ['pipe', 'pipe', 'inherit'], timeout: 60_000, env: { ...env, TERM: 'xterm' } };
  const child = spawn('python3', args, options);
  let output = '';
  let isAnswered = false;
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
    if (isAnswered || !output.includes(question)) return;
    isAnswered = true;
    child.stdin.write(keys);
  });
  try {
    const [code] = await once(child, 'exit');
    return { code, output };
  } finally {
    child.kill('SIGKILL');
  }
}

describe('at a terminal', T, () => {
  test('a no, the answer that is chosen at first, and Ctrl+C change nothing', async () => {
    const { file, site } = await filledSite(tmp);
    const before = operationRows(site);
    for (const keys of ['n', '\r', '\x03']) {
      const { code, output } = await answered(file, keys);
      assert.equal(code, 0, output);
      assert.match(
        output,
        /Remove the lists of at most \d+ operations \(0\.0 MB\) of site docs for good, and approve 90 days/,
      );
      assert.match(output, /Nothing was changed\./);
    }
    assert.deepEqual(operationRows(site), before);
    assert.deepEqual(records(site), { approvals: [], runs: [] });
  });

  test('a yes removes the lists', async () => {
    const { file, site } = await filledSite(tmp);
    const { code, output } = await answered(file, 'y');
    assert.equal(code, 0, output);
    assert.match(output, /Removed the lists of/);
    assert.ok(isAlwaysDue(site));
    assert.deepEqual(records(site).approvals, [['docs', '90']]);
  });

  test('what a yes means stands beside the question, also when the report goes into a file', async () => {
    const { file } = await filledSite(tmp);
    const report = path.join(tmp, 'report.txt');
    const { output } = await answered(file, 'n', report);
    for (const part of [
      /before 2\d{3}-/,
      /THIS CANNOT BE UNDONE/,
      /as the shortest time for this site/,
      /storage reset/,
    ]) {
      assert.match(output, part);
      assert.doesNotMatch(readFileSync(report, 'utf8'), part);
    }
    assert.match(readFileSync(report, 'utf8'), /With 90 days: /);
  });

  test('the approval that a yes replaces stands there too, when the report goes into a file', async () => {
    const { file, site } = await filledSite(tmp);
    const question = async (name) => {
      const report = path.join(tmp, `${name}.txt`);
      return (await answered(file, 'n', report)).output;
    };
    assert.match(await question('none'), /Nothing is approved for site docs yet\./);
    const approve = () => assert.equal(gc(file, '--site', 'docs', '--apply', '--yes').status, 0);
    setKeepDays(file, 'forever');
    approve();
    setKeepDays(file, 90);
    const ofForever = await question('forever');
    assert.match(ofForever, /Approved for site docs now: "forever", by operator:cli on 2/);
    assert.match(
      ofForever,
      /A YES REPLACES THAT, which allowed no removal at all\. From then on 90 days is approved\./,
    );
    assert.deepEqual(records(site).approvals, [['docs', 'forever']]);
    approve();
    assert.match(
      await question('same'),
      /Approved for site docs now: 90 days, by .*\s+A yes approves the same again\./,
    );
    setKeepDays(file, 'forever');
    const toForever = await answered(file, 'n', null, 'Approve "forever"');
    assert.match(toForever.output, /now: 90 days, by [^]*A YES REPLACES THAT\. From then on "forever" is approved/);
  });
});

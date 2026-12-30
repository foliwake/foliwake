// `foliwake operation gc` on a large state database: it reads one stored body at a time, so a process whose memory is
// far smaller than the database gets through it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { fillLarge, makeState, project } from './detail-removal-site.js';

const MEASURE = fileURLToPath(new URL('./detail-removal-measure.mjs', import.meta.url));
const DATABASE_MB = 100;
const HEAP_MB = 48;

test('a database of twice the memory of the process', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-detail-large-'));
  try {
    const { file, sites } = await project(dir);
    const site = sites.get('docs');
    const db = await makeState(site);
    const made = fillLarge(db, DATABASE_MB);
    db.close();
    assert.ok(statSync(site.dbPath).size > 0.9 * DATABASE_MB * 1024 ** 2);
    const args = [`--max-old-space-size=${HEAP_MB}`, '--no-warnings', MEASURE, file];
    const ran = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 90_000 });
    assert.equal(ran.status, 0, ran.stderr);
    const { report, startMB, peakMB } = JSON.parse(ran.stdout);
    t.diagnostic(`${DATABASE_MB} MB in ${report.scanMs} ms; memory ${startMB} MB at the start, ${peakMB} MB at most`);
    assert.equal(report.blocked, null);
    assert.equal(report.removable.syncs.operations, made.syncs);
    assert.equal(report.removable.previews.operations, made.previews - 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

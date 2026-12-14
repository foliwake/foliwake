// `foliwake index build` and `foliwake index verify` through the real CLI: deterministic output whatever the input
// order, format or memory budget; each policy rule refuses through the CLI as it does in the library; nothing is
// left at --out or in the work folder after a refusal; no output holds a row value.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import { documentText } from './fixtures.js';

const T = { timeout: 120_000 };
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');
const run = promisify(execFile);

/** A value in every row; no command output may contain it. */
const SENTINEL = 'SENTINEL-VALUE-7Q';

const ROWS = Array.from({ length: 300 }, (_, i) => ({
  id: `s${String(i).padStart(4, '0')}`,
  name: `${SENTINEL} ${i}`,
  lat: `${(i % 170) - 85}.5`,
  lng: `${(i % 350) - 175}.25`,
  hours: { mon: `9-${i % 24}`, tue: 'closed' },
  is_public: i % 7 === 0 ? 'false' : 'true',
}));

function csvOf(rows) {
  const quote = (text) => `"${text.replaceAll('"', '""')}"`;
  const lines = rows.map((r) => [r.id, r.name, r.lat, r.lng, quote(JSON.stringify(r.hours)), r.is_public].join(','));
  return `id,name,lat,lng,hours,is_public\n${lines.join('\n')}\n`;
}

function jsonlOf(rows) {
  return rows.map((r) => JSON.stringify({ ...r, lat: Number(r.lat), lng: Number(r.lng) })).join('\n');
}

function shuffled(rows) {
  return rows
    .map((row, i) => ({ row, k: (i * 7919) % rows.length }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.row);
}

async function cli(args, options = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { ...options, maxBuffer: 16 << 20 });
    return { code: 0, out: stdout + stderr };
  } catch (error) {
    return { code: error.code, out: `${error.stdout}${error.stderr}` };
  }
}

/** A temporary folder with the dataset document (accepted digest filled in) and the inputs. */
async function workspace(change = (d) => d) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-index-cli-'));
  await writeFile(path.join(dir, 'd.json'), documentText(change));
  const probe = await cli(['index', 'build', 'x.csv', '--dataset', 'd.json', '--file', 'stores', '--out', 'x.fwix'], {
    cwd: dir,
  });
  const digest = /sha256:[0-9a-f]{64}/.exec(probe.out)?.[0];
  if (digest !== undefined)
    await writeFile(
      path.join(dir, 'd.json'),
      documentText((d) => ({ ...change(d), acceptedSchema: digest })),
    );
  await writeFile(path.join(dir, 'rows.csv'), csvOf(ROWS));
  await writeFile(path.join(dir, 'shuffled.csv'), csvOf(shuffled(ROWS)));
  await writeFile(path.join(dir, 'rows.jsonl.gz'), gzipSync(jsonlOf(shuffled(ROWS))));
  return dir;
}

const sha256 = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

function build(dir, input, out, ...extra) {
  return cli(['index', 'build', input, '--dataset', 'd.json', '--file', 'stores', '--out', out, ...extra], {
    cwd: dir,
  });
}

test('one file whatever the input order, format and memory budget; verify reads it whole', T, async () => {
  const dir = await workspace();
  try {
    const first = await build(dir, 'rows.csv', 'a.fwix');
    assert.equal(first.code, 0, 'the build failed');
    assert.ok(/rows read 300, not public 43, records 257/.test(first.out), 'the counts');
    assert.ok(/no secret check/.test(first.out), 'the secret check line');
    assert.equal((await build(dir, 'shuffled.csv', 'b.fwix', '--memory', '1m', '--block-size', '16k')).code, 0);
    assert.equal((await build(dir, 'rows.jsonl.gz', 'c.fwix')).code, 0);
    const hashes = await Promise.all(['a', 'b', 'c'].map((n) => sha256(path.join(dir, `${n}.fwix`))));
    assert.ok(
      hashes.every((h) => h === hashes[0]),
      'input order, format or memory changed the bytes',
    );
    const verified = await cli(['index', 'verify', 'a.fwix'], { cwd: dir });
    assert.ok(verified.code === 0 && /257 records/.test(verified.out), 'verify');
    for (const result of [first, verified]) assert.ok(!result.out.includes(SENTINEL), 'an output holds a row value');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the policy refuses through the CLI before a file is written: P1, P2, P3, P4, P5, P8', T, async () => {
  const cases = [
    ['P1', (d) => ({ ...d, files: [{ ...d.files[0], key: ['secret_id'] }] }), /not an authorized column/],
    ['P2', (d) => ({ ...d, public: { acknowledge: 'yes' } }), /every row of stores is public/],
    ['P3', (d) => ({ ...d, columns: [...d.columns.slice(0, 4), { name: 'hours', type: 'json' }] }), /"paths" or/],
    ['P4', (d) => ({ ...d, columns: [...d.columns, { name: 'mail', type: 'string', from: 'name' }] }), /personal/],
    ['P5', (d) => ({ ...d, files: [{ ...d.files[0], payload: 'bytes' }] }), /bytes payload/],
  ];
  for (const [rule, change, pattern] of cases) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-index-cli-'));
    try {
      await writeFile(path.join(dir, 'd.json'), documentText(change));
      await writeFile(path.join(dir, 'rows.csv'), csvOf(ROWS));
      const result = await build(dir, 'rows.csv', 'out.fwix');
      assert.ok(result.code === 1 && /SOURCE_CONFIG_INVALID/.test(result.out) && pattern.test(result.out), rule);
      assert.ok(!(await readdir(dir)).includes('out.fwix'), `${rule}: a file was written`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-index-cli-'));
  try {
    await writeFile(path.join(dir, 'd.json'), documentText());
    await writeFile(path.join(dir, 'rows.csv'), csvOf(ROWS));
    const result = await build(dir, 'rows.csv', 'out.fwix');
    assert.ok(result.code === 1 && /SCHEMA_NOT_ACCEPTED: .*sha256:[0-9a-f]{64}/s.test(result.out), 'P8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P6: a credential value of the site configuration in a row refuses the build, without the value', T, async () => {
  const dir = await workspace();
  const secret = `${SENTINEL} 12`;
  try {
    const config = {
      sites: [{ id: 'demo', sources: [{ id: 'x', plugin: 'tabular', credentials: { token: 'DEMO_TOKEN' } }] }],
    };
    await writeFile(path.join(dir, 'site.json'), JSON.stringify(config));
    const env = { ...process.env, DEMO_TOKEN: secret };
    const result = await cli(
      [
        'index',
        'build',
        'rows.csv',
        '--dataset',
        'd.json',
        '--file',
        'stores',
        '--out',
        'o.fwix',
        '--config',
        'site.json',
      ],
      { cwd: dir, env },
    );
    assert.ok(result.code === 1 && /SECRET_IN_ROW: row 13: column "name"/.test(result.out), 'the secret was not found');
    assert.ok(!result.out.includes(SENTINEL), 'the refusal printed a value');
    assert.ok(!(await readdir(dir)).some((name) => name.includes('o.fwix')), 'a file was left');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a refused build leaves no output, no partial file and an empty work folder', T, async () => {
  const dir = await workspace();
  try {
    const twice = csvOf([...ROWS, { ...ROWS[3] }]);
    await writeFile(path.join(dir, 'dup.csv'), twice);
    await rm(path.join(dir, 'w'), { force: true, recursive: true });
    await writeFile(path.join(dir, 'placeholder'), '');
    const work = await mkdtemp(path.join(dir, 'work-'));
    const result = await build(dir, 'dup.csv', 'out.fwix', '--work', work);
    assert.ok(result.code === 1 && /ROW_INVALID: rows 4 and 301 have the same key/.test(result.out), 'duplicates');
    assert.ok(!(await readdir(dir)).some((name) => name.includes('out.fwix')), 'an output or partial file was left');
    assert.equal((await readdir(work)).length, 0, 'the work folder was not removed');
    const bad = await cli(['index', 'verify', 'd.json'], { cwd: dir });
    assert.ok(bad.code === 1 && /NOT_FWIX/.test(bad.out), 'verify of a file that is not .fwix');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a group file: rows that share a key are one record, in primary-key order', T, async () => {
  const group = (d) => ({
    ...d,
    columns: [...d.columns, { name: 'city', type: 'string', from: 'lat' }],
    files: [{ name: 'stores', key: ['city'], payload: 'row-json-group/1', primaryKey: ['id'], tag: 'by-lat/1' }],
  });
  const dir = await workspace(group);
  try {
    const result = await build(dir, 'rows.csv', 'g.fwix');
    const groups = new Set(ROWS.filter((r) => r.is_public === 'true').map((r) => r.lat)).size;
    assert.ok(result.code === 0 && result.out.includes(`records ${groups}\n`), 'grouped records');
    const verified = await cli(['index', 'verify', 'g.fwix'], { cwd: dir });
    assert.ok(verified.code === 0 && /payload row-json-group\/1/.test(verified.out), 'verify');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

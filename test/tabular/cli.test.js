// `foliwake index build` and `foliwake index verify` through the real CLI: deterministic output whatever the input
// order, format or memory budget; each policy rule refuses through the CLI as it does in the library; nothing is
// left at --out or in the work folder after a refusal; no output holds a row value.
import '../isolate-ledger.js';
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

/** A value in every row, and one in every key; no command output may contain either. */
const SENTINEL = 'SENTINEL-VALUE-7Q';
const KEY_SENTINEL = 'KEYSENTINEL';

const rowsOf = (count) =>
  Array.from({ length: count }, (_, i) => ({
    id: `${KEY_SENTINEL}${String(i).padStart(6, '0')}`,
    name: `${SENTINEL} ${i}`,
    lat: `${(i % 170) - 85}.5`,
    lng: `${(i % 350) - 175}.25`,
    hours: { mon: `9-${i % 24}`, tue: 'closed' },
    is_public: i % 7 === 0 ? 'false' : 'true',
  }));
const ROWS = rowsOf(300);

/** True when no command output holds a row value or a key. */
const clean = (out) => !out.includes(SENTINEL) && !out.includes(KEY_SENTINEL);

function csvOf(rows) {
  const quote = (text) => `"${text.replaceAll('"', '""')}"`;
  const lines = rows.map((r) => [r.id, r.name, r.lat, r.lng, quote(JSON.stringify(r.hours)), r.is_public].join(','));
  return `id,name,lat,lng,hours,is_public\n${lines.join('\n')}\n`;
}

function jsonlOf(rows) {
  return rows.map((r) => JSON.stringify(r)).join('\n');
}

function shuffled(rows) {
  return rows
    .map((row, i) => ({ row, k: (i * 7919) % rows.length }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.row);
}

async function cli(args, options = {}) {
  try {
    // A hard deadline of its own: the child is killed even when the test's timeout is not reached.
    const limits = { maxBuffer: 16 << 20, timeout: 100_000, killSignal: 'SIGKILL' };
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { ...options, ...limits });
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
    for (const result of [first, verified]) assert.ok(clean(result.out), 'an output holds a row value or a key');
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
    const site = {
      id: 'demo',
      code: { root: '.', repository: null },
      sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
      storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-unused' },
      stateDir: './.foliwake',
      liveHosts: ['127.0.0.1'],
      previewBaseHost: 'localhost',
      previewTokenEnv: 'DEMO_TOKEN',
    };
    const config = { version: 1, sites: [site] };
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
    assert.ok(clean(result.out), 'the refusal printed a value');
    assert.ok(!(await readdir(dir)).some((name) => name.includes('o.fwix')), 'a file was left');
    await writeFile(path.join(dir, 'broken.json'), '{"version":1,"sites":[{"id":"demo"}]}');
    const broken = await cli(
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
        'broken.json',
      ],
      { cwd: dir, env },
    );
    assert.ok(
      broken.code === 1 && /CONFIG_INVALID/.test(broken.out),
      'an invalid configuration did not stop the build',
    );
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
    assert.ok(clean(result.out), 'the refusal printed a key');
    const json = await build(dir, 'dup.csv', 'out.fwix', '--json');
    assert.ok(json.code === 1 && clean(json.out), 'the JSON refusal printed a key');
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

/** Rows whose keys hold 40 hex digits: incompressible index entries, so a large file needs two index levels. */
const hexRows = (count) =>
  rowsOf(count).map((row, i) => ({
    ...row,
    id: `${KEY_SENTINEL}${createHash('sha256').update(`${i}`).digest('hex').slice(0, 40)}`,
  }));

test('a build that spills writes the bytes of one in memory: other input order, two levels, groups', T, async () => {
  const dir = await workspace();
  try {
    const many = hexRows(120_000);
    await writeFile(path.join(dir, 'a.csv'), csvOf(many));
    await writeFile(path.join(dir, 'b.csv'), csvOf(shuffled(many)));
    const small = await build(dir, 'a.csv', 'small.fwix', '--memory', '16m', '--block-size', '4k', '--json');
    const large = await build(dir, 'b.csv', 'large.fwix', '--memory', '1g', '--block-size', '4k', '--json');
    const report = (result) => JSON.parse(result.out.slice(result.out.indexOf('{')));
    assert.ok(small.code === 0 && large.code === 0, 'a build failed');
    assert.ok(report(small).sort.runs > 1 && report(large).sort.runs === 0, 'the 16 MiB budget did not spill');
    assert.ok(report(small).levels === 2, 'two index levels');
    const [a, b] = await Promise.all(['small', 'large'].map((n) => sha256(path.join(dir, `${n}.fwix`))));
    assert.ok(a === b, 'the memory budget or the input order changed the bytes');
    assert.ok(clean(small.out) && clean(large.out), 'an output holds a row value or a key');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a group file across run files: the same bytes in 1 MiB and in memory', T, async () => {
  const group = (d) => ({
    ...d,
    columns: [...d.columns, { name: 'city', type: 'string', from: 'lat' }],
    files: [{ name: 'stores', key: ['city'], payload: 'row-json-group/1', primaryKey: ['id'], tag: 'by-lat/1' }],
  });
  const dir = await workspace(group);
  try {
    await writeFile(path.join(dir, 'many.csv'), csvOf(shuffled(rowsOf(20_000))));
    const small = await build(dir, 'many.csv', 'small.fwix', '--memory', '1m', '--json');
    const large = await build(dir, 'many.csv', 'large.fwix', '--memory', '1g', '--json');
    const runs = JSON.parse(small.out.slice(small.out.indexOf('{'))).sort.runs;
    assert.ok(small.code === 0 && large.code === 0 && runs > 1, 'a build failed or did not spill');
    const [a, b] = await Promise.all(['small', 'large'].map((n) => sha256(path.join(dir, `${n}.fwix`))));
    assert.ok(a === b, 'groups across runs changed the bytes');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Waits until `check` is true, at most `ms`; false when the time ran out. */
async function waitFor(check, ms) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test('an interrupted build leaves the previous output as it was, and no staging or work folder', T, async () => {
  const dir = await workspace();
  let child = null;
  try {
    await writeFile(path.join(dir, 'many.csv'), csvOf(rowsOf(150_000)));
    assert.equal((await build(dir, 'rows.csv', 'out.fwix')).code, 0);
    const before = await sha256(path.join(dir, 'out.fwix'));
    const work = await mkdtemp(path.join(dir, 'work-'));
    const args = [
      CLI,
      'index',
      'build',
      'many.csv',
      '--dataset',
      'd.json',
      '--file',
      'stores',
      '--out',
      'out.fwix',
      '--work',
      work,
      '--memory',
      '1m',
    ];
    child = execFile(process.execPath, args, { cwd: dir, timeout: 100_000, killSignal: 'SIGKILL' });
    const ended = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    // Interrupted once the build has written a run file: it has started, and it is not done.
    const runFile = async () => {
      const folders = await readdir(work);
      return folders.length > 0 && (await readdir(path.join(work, folders[0]))).some((n) => n.startsWith('run-'));
    };
    assert.ok(await waitFor(runFile, 60_000), 'the build wrote no run file');
    child.kill('SIGTERM');
    assert.ok((await ended) === 143, 'the build was not interrupted');
    assert.ok((await sha256(path.join(dir, 'out.fwix'))) === before, 'the previous output changed');
    assert.ok(!(await readdir(dir)).some((name) => name.includes('.staging-')), 'a staging folder was left');
    assert.equal((await readdir(work)).length, 0, 'the work folder was left');
  } finally {
    if (child !== null && child.exitCode === null) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'no positional input reads nothing from standard input; a named config may not replace the folder one',
  T,
  async () => {
    const dir = await workspace();
    try {
      const args = [CLI, 'index', 'build', '--dataset', 'd.json', '--file', 'stores', '--out', 'o.fwix'];
      for (const extra of [[], ['--json']]) {
        const piped = await new Promise((resolve) => {
          const options = { cwd: dir, timeout: 60_000, killSignal: 'SIGKILL' };
          const child = execFile(process.execPath, [...args, ...extra], options, (error, stdout, stderr) =>
            resolve({ code: error?.code ?? 0, out: `${stdout}${stderr}` }),
          );
          child.stdin.end(`${KEY_SENTINEL}${SENTINEL}\n`);
        });
        assert.ok(piped.code !== 0 && clean(piped.out), 'piped input reached the output');
      }
      const site = {
        id: 'demo',
        code: { root: '.', repository: null },
        sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
        storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-unused' },
        stateDir: './.foliwake',
        liveHosts: ['127.0.0.1'],
        previewBaseHost: 'localhost',
      };
      const config = (token) => JSON.stringify({ version: 1, sites: [{ ...site, previewTokenEnv: token }] });
      await writeFile(path.join(dir, 'foliwake.config.json'), config('FOLDER_TOKEN'));
      await writeFile(path.join(dir, 'other.json'), config('OTHER_TOKEN'));
      const conflict = await build(dir, 'rows.csv', 'o.fwix', '--config', 'other.json');
      assert.ok(conflict.code === 1 && /CONFIG_CONFLICT/.test(conflict.out), 'a named config replaced the folder one');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('broken gzip input stops the build with an input refusal and leaves no scratch', T, async () => {
  const dir = await workspace();
  try {
    const whole = gzipSync(csvOf(ROWS));
    const broken = Buffer.concat([whole.subarray(0, whole.length / 2), Buffer.alloc(64, 7)]);
    await writeFile(path.join(dir, 'bad.csv.gz'), broken);
    const work = await mkdtemp(path.join(dir, 'work-'));
    for (const input of ['bad.csv.gz', 'missing.csv.gz']) {
      const result = await build(dir, input, 'o.fwix', '--work', work);
      assert.ok(result.code === 1 && /INPUT_INVALID|ENOENT/.test(result.out) && clean(result.out), input);
      assert.equal((await readdir(work)).length, 0, `${input}: the work folder was left`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two rows of one group with one primary key are refused, also in different runs', T, async () => {
  const group = (d) => ({
    ...d,
    columns: [...d.columns, { name: 'city', type: 'string', from: 'lat' }],
    files: [{ name: 'stores', key: ['city'], payload: 'row-json-group/1', primaryKey: ['id'], tag: 'by-lat/1' }],
  });
  const dir = await workspace(group);
  try {
    const many = rowsOf(20_000);
    await writeFile(path.join(dir, 'dup.csv'), csvOf([...many, { ...many[5] }]));
    const result = await build(dir, 'dup.csv', 'o.fwix', '--memory', '1m');
    const named = /rows 6 and 20001 have the same key and primary key/.test(result.out);
    assert.ok(result.code === 1 && named && clean(result.out), 'duplicate across runs');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('gzip input with data after its last member is refused, not cut short', T, async () => {
  const dir = await workspace();
  try {
    const [head, tail] = [
      gzipSync(csvOf(ROWS.slice(0, 10))),
      gzipSync(csvOf(ROWS.slice(10)).split('\n').slice(1).join('\n')),
    ];
    await writeFile(path.join(dir, 'two.csv.gz'), Buffer.concat([head, tail]));
    await writeFile(path.join(dir, 'gap.csv.gz'), Buffer.concat([head, Buffer.from([0]), tail]));
    const two = await build(dir, 'two.csv.gz', 'two.fwix');
    assert.ok(two.code === 0 && /rows read 300/.test(two.out), 'two gzip members are one input');
    const gap = await build(dir, 'gap.csv.gz', 'gap.fwix');
    assert.ok(gap.code === 1 && /data after the end of the gzip stream/.test(gap.out), 'trailing data was dropped');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

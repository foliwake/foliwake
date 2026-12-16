// `foliwake index build <table.csv> --key <column> --out <file.fwix>`: one table, no dataset document. The file is the
// one a document gives; the columns are named before the work; a refusal says where a spreadsheet shows the problem.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { encodeKey, openIndexedFile } from '@foliwake/indexed-file';

import { fileRangeSource } from '../../dist/tabular/file-source.js';
import { tableName } from '../../dist/tabular/key-table.js';

const T = { timeout: 120_000 };
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');
const AIRPORTS = 'code,name,lat\n007,"Batumi, int",41.61\nTBS,Tbilisi,41.66\nAAA,,-17.35\n';
const OUT = 'content/data/airports.fwix';

let folder;
beforeEach(() => (folder = mkdtempSync(path.join(os.tmpdir(), 'foliwake-key-table-'))));
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const write = (name, text) => writeFileSync(path.join(folder, name), text);
const read = (name) => readFileSync(path.join(folder, name));

/** No file of the result, and no staging folder of one. */
const assertNoFile = () =>
  assert.deepEqual(
    readdirSync(folder).filter((name) => name.includes('.fwix')),
    [],
  );

function build(args, env = {}) {
  const options = { cwd: folder, env: { ...process.env, ...env }, timeout: 60_000, killSignal: 'SIGKILL' };
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, 'index', 'build', ...args], options, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
  });
}

async function rowsOf(file, keys) {
  const { source, close } = await fileRangeSource(path.join(folder, file));
  const opened = await openIndexedFile(source);
  const rows = [];
  for (const key of keys) {
    const found = await opened.get(encodeKey(opened.meta.key, [key].flat()));
    rows.push(found && JSON.parse(new TextDecoder().decode(found.payload)));
  }
  await close();
  return { rows, meta: opened.meta };
}

describe('a table becomes a file', T, () => {
  test('one line: the columns first, then the file; values are text, an empty cell is null', async () => {
    write('airports.csv', AIRPORTS);
    const run = await build(['airports.csv', '--key', 'code', '--out', OUT]);
    assert.equal(run.code, 0, run.stderr);
    const [first, second, third, secrets] = run.stdout.split('\n');
    assert.equal(first, 'These 3 columns become public: code, name, lat');
    assert.equal(second, `Built ${OUT}: 3 rows, ${read(OUT).length} bytes, checked. Tag: airports/1`);
    assert.equal(third, 'Look rows up by code.');
    assert.match(secrets, /^Not compared with passwords and keys \(no secret check\)/);
    const { rows, meta } = await rowsOf(OUT, ['007', 'AAA', 'none']);
    assert.deepEqual(rows, [
      { code: '007', name: 'Batumi, int', lat: '41.61' },
      { code: 'AAA', name: null, lat: '-17.35' },
      null,
    ]);
    assert.equal(meta.tag, 'airports/1');
  });

  test('the bytes are those of the same build under a dataset document', async () => {
    write('airports.csv', AIRPORTS);
    const report = JSON.parse((await build(['airports.csv', '--key', 'code', '--out', OUT, '--json'])).stdout);
    const columns = ['code', 'name', 'lat'].map((name) => ({ name, type: 'string', required: name === 'code' }));
    const dataset = {
      name: 'airports',
      columns,
      public: { acknowledge: 'every row of airports is public' },
      acceptedSchema: report.schemaDigest,
      files: [{ name: 'airports', key: ['code'], tag: 'airports/1' }],
    };
    write('d.json', JSON.stringify({ datasets: [dataset] }));
    const run = await build(['airports.csv', '--dataset', 'd.json', '--file', 'airports', '--out', 'd.fwix']);
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(read('d.fwix'), read(OUT));
  });

  test('a table from a spreadsheet: byte order mark, semicolons, CRLF; tabs; gzip', async () => {
    const rows = AIRPORTS.replace('"Batumi, int"', 'Batumi');
    write('airports.csv', rows);
    write('excel.csv', `﻿${rows.replaceAll(',', ';').replaceAll('\n', '\r\n')}`);
    write('tabs.txt.csv', rows.replaceAll(',', '\t'));
    write('packed.csv.gz', gzipSync(rows));
    await build(['airports.csv', '--key', 'code', '--out', OUT]);
    for (const table of ['excel.csv', 'tabs.txt.csv', 'packed.csv.gz']) {
      const run = await build([table, '--key', 'code', '--out', 'other/airports.fwix']);
      assert.equal(run.code, 0, run.stderr);
      assert.deepEqual(read('other/airports.fwix'), read(OUT), table);
    }
  });

  test('--columns limits them, the key is always in; two key columns; what is new since the last file', async () => {
    write('trains.csv', 'line,station,time,note\n1,A,10:00,x\n1,B,10:05,y\n');
    const args = ['trains.csv', '--key', 'line, station', '--out', 'trains.fwix'];
    const first = await build([...args, '--columns', 'time']);
    assert.match(
      first.stdout,
      /^These 3 columns become public: line, station, time\nBuilt .*\nLook rows up by line and st/,
    );
    assert.deepEqual((await rowsOf('trains.fwix', [['1', 'B']])).rows, [{ line: '1', station: 'B', time: '10:05' }]);
    const second = await build(args);
    assert.match(second.stdout, /^These 4 columns .*\nNew since the file that is there now: note\n/);
  });

  test('the name of the data comes from the name of the file', () => {
    const names = ['data/Air Ports_2.fwix', 'аэропорты.fwix', `${'a'.repeat(40)}.fwix`, '-x-.fwix'];
    assert.deepEqual(names.map(tableName), ['air-ports-2', 'table', 'a'.repeat(32), 'x']);
  });
});

describe('a refusal in plain words leaves no file', T, () => {
  async function refused(csv, args = ['--key', 'id'], env = {}) {
    write('t.csv', csv);
    const run = await build(['t.csv', ...args, '--out', 'x.fwix'], env);
    assert.equal(run.code, 1);
    assertNoFile();
    return run;
  }

  test('a column that is not there: the names that are', async () => {
    const { stderr, stdout } = await refused('id,name\na,b\n', ['--key', 'ID']);
    assert.equal(stdout, '');
    assert.match(stderr, /^t\.csv has no column "ID"\.\nIts columns are: id, name\n.*capital letters included\.\n$/);
    const columns = await refused('id,name\na,b\n', ['--key', 'id', '--columns', 'name,town']);
    assert.match(columns.stderr, /^t\.csv has no column "town"\.\nIts columns are: id, name\n/);
    const separator = await refused('id;name\na;b\n', ['--key', 'id', '--delimiter', ',']);
    assert.match(separator.stderr, /add --delimiter ";" or --delimiter tab\./);
  });

  test('two rows with one key, an empty key, a row cut short: the row of the spreadsheet, never a value', async () => {
    const cases = [
      ['id,name\nSECRET,a\nb,b\nSECRET,c\n', /^t\.csv: rows 2 and 4 have the same id\. .*\n.*--key id,<column>\n/],
      ['id,name\na,"two\nlines"\n,SECRET\n', /^t\.csv, row 3: the column "id" is empty\..* delete the row\.\n/],
      ['id,name\na,b\nSECRET\n', /^t\.csv, row 3: 1 cell, but the header line has 2\./],
      ['id,name\na,"SECRET\n', /^t\.csv, row 2: a quoted field is not closed\.\n/],
    ];
    for (const [csv, text] of cases) {
      const { stderr } = await refused(csv);
      assert.match(stderr, text);
      assert.match(stderr, /the header line is row 1\.\n$/);
      assert.ok(!stderr.includes('SECRET'));
    }
  });

  test('the second of two tables: its own name and row; a column it lacks', async () => {
    write('a.csv', 'id,name\n1,a\n2,b\n');
    write('b.csv', 'id,name\n3,a\n2,b\n');
    write('c.csv', 'id\n9\n');
    const args = ['--key', 'id', '--out', 'x.fwix'];
    const same = await build(['a.csv', 'b.csv', ...args]);
    assert.match(same.stderr, /^Row 3 of a\.csv and row 3 of b\.csv have the same id\./);
    assert.match(
      (await build(['a.csv', 'c.csv', ...args])).stderr,
      /^c\.csv has no column "name", which a\.csv has\.\n/,
    );
  });

  test('not UTF-8, no header, no file, a header without names', async () => {
    const latin = Buffer.concat([Buffer.from('id,name\na,'), Buffer.of(0xe9, 0x0a)]);
    assert.match((await refused(latin)).stderr, /Save it again as "CSV UTF-8"\./);
    assert.match((await refused('')).stderr, /^t\.csv is empty\./);
    assert.match((await refused('id,,c\n1,2,3\n')).stderr, /Column 2 has no name in the header line/);
    assert.match((await refused('id,c,c\n1,2,3\n')).stderr, /Two columns have the name "c"/);
    assert.match((await build(['no.csv', '--key', 'id', '--out', 'x.fwix'])).stderr, /^There is no file no\.csv\.\n$/);
  });

  test('JSONL is no table: refused by its name, and nothing of it is shown', async () => {
    write('rows.jsonl', '{"id":"SECRET"}\n');
    const run = await build(['rows.jsonl', '--key', 'id', '--out', 'x.fwix']);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /^rows\.jsonl: --key takes a CSV table\. JSONL needs a dataset document/);
    assert.ok(!run.stderr.includes('SECRET'));
  });

  test('a list that can be read in two ways; one column with a comma in its name', async () => {
    const both = 'id,name,"id,name"\n1,Alice,SECRET\n';
    for (const args of [
      ['--key', 'id', '--columns', 'id,name'],
      ['--key', 'id,name'],
    ]) {
      const { stderr } = await refused(both, args);
      assert.match(
        stderr,
        /id,name can mean the columns "id", "name", or the one column "id,name"\.\nGive that column/,
      );
    }
    const repeated = 'id,name,"name,name","name,"\n1,SECRET,a,b\n';
    for (const list of ['name,name', 'name,']) {
      for (const args of [
        ['--key', 'id', '--columns', list],
        ['--key', list],
      ]) {
        const { stderr } = await refused(repeated, args);
        assert.ok(stderr.includes(`${list} can mean the column "name", or the one column "${list}".\n`), stderr);
      }
    }
    write('t.csv', 'id,"Town, country"\n1,Batumi\n');
    const one = await build(['t.csv', '--key', 'id', '--columns', 'Town, country', '--out', 'x.fwix']);
    assert.match(one.stdout, /^These 2 columns become public: id, Town, country\n/);
  });

  test('two separators that both give the key, with other columns: the person decides', async () => {
    const csv = 'id;label,id,tail\n1;public,private,other\n';
    const { stderr, stdout } = await refused(csv, ['--key', 'id', '--columns', 'id']);
    assert.equal(stdout, '');
    assert.match(stderr, /^t\.csv can be read in more than one way\. Add the one that is right:\n/);
    assert.match(stderr, /\n {2}--delimiter "," gives the columns: id;label, id, tail\n/);
    assert.match(stderr, /\n {2}--delimiter ";" gives the columns: id, label,id,tail\n$/);
    const run = await build(['t.csv', '--key', 'id', '--columns', 'id', '--delimiter', ';', '--out', 'x.fwix']);
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual((await rowsOf('x.fwix', ['1', 'private'])).rows, [{ id: '1' }, null]);
  });

  test('a later table with one more column is refused, unless the columns are named', async () => {
    write('a.csv', 'id,name\n1,a\n');
    write('b.csv', 'name,city,id\nb,Tbilisi,2\n');
    write('c.csv', 'name,id\nc,3\n');
    const args = ['--key', 'id', '--out', 'x.fwix'];
    const more = await build(['a.csv', 'b.csv', ...args]);
    assert.equal(more.code, 1);
    assert.match(more.stderr, /^b\.csv has a column "city", which a\.csv lacks\.\n.*\nOr name the columns to take/);
    const named = await build(['a.csv', 'b.csv', ...args, '--columns', 'name']);
    assert.equal(named.code, 0, named.stderr);
    const reordered = await build(['a.csv', 'c.csv', ...args]);
    assert.equal(reordered.code, 0, reordered.stderr);
    assert.deepEqual((await rowsOf('x.fwix', ['3'])).rows, [{ id: '3', name: 'c' }]);
  });
});

describe('the credentials of the site', T, () => {
  const SECRET = 'not-public-1';
  const ENV = { DEMO_TOKEN: SECRET };
  const CONFIG = ['--config', 'site.json'];

  beforeEach(() => {
    const source = { id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } };
    const site = { id: 'demo', code: { root: '.' }, previewTokenEnv: 'DEMO_TOKEN', sources: [source] };
    write('site.json', JSON.stringify({ version: 1, sites: [site] }));
  });

  test('in a row: its place, and the count of what was compared when there is none', async () => {
    write('t.csv', `id,name\na,${SECRET}\n`);
    const args = ['t.csv', '--key', 'id', ...CONFIG, '--out', 'x.fwix'];
    const { code, stderr } = await build(args, ENV);
    assert.equal(code, 1);
    assert.match(stderr, /t\.csv, row 2: the column "name" holds a password or key of this site\./);
    assert.ok(!stderr.includes(SECRET));
    assertNoFile();
    const clean = await build(args, { DEMO_TOKEN: 'another' });
    assert.match(clean.stdout, /\nsecret check: 1 credential value\(s\) of .*site\.json\.\n$/);
  });

  test('in the header line: its position, and nothing is printed of any name', async () => {
    const tables = [
      [`id,${SECRET}\n1,x\n`, ['--key', 'id'], 2],
      [`id;x;${SECRET}\n1;x;y\n`, ['--key', 'id'], 3],
      [`id,${SECRET}\n1,x\n`, ['--key', 'code'], 2],
      [`id,${SECRET}\n1,x\n`, ['--key', 'id', '--delimiter', ','], 2],
    ];
    for (const [csv, args, position] of tables) {
      write('t.csv', csv);
      const { code, stdout, stderr } = await build(['t.csv', ...args, ...CONFIG, '--out', 'x.fwix'], ENV);
      assert.deepEqual([code, stdout], [1, '']);
      const text = `t.csv: column ${position} of the header line holds a password or key of this site.`;
      assert.ok(stderr.startsWith(text), stderr);
      assert.ok(!stderr.includes(SECRET));
    }
    write('t.csv', 'id\n1\n');
    write('u.csv', `id,${SECRET}\n2,x\n`);
    const second = await build(['t.csv', 'u.csv', '--key', 'id', ...CONFIG, '--out', 'x.fwix'], ENV);
    assert.match(second.stderr, /^u\.csv: column 2 of the header line/);
    assert.ok(!second.stderr.includes(SECRET));
  });

  test('a suggested command keeps every option: run as it is, it still finds the credential', async () => {
    write('c.csv', `id;email;note\n1;a@example.com;${SECRET}\n`);
    const given = ['--delimiter', ';', '--block-size', '8k', '--memory', '2m'];
    const args = ['c.csv', '--key', 'id', ...given, '--out', 'c.fwix'];
    for (const [more, env] of [
      [CONFIG, ENV],
      [[], { ...ENV, FOLIWAKE_CONFIG: 'site.json' }],
    ]) {
      const { stderr } = await build([...args, ...more], env);
      const command = stderr.split('\n').find((line) => line.includes('--columns id,note '));
      assert.match(command, / --delimiter ';' --block-size 8k --memory 2m --config \S*site\.json --out c\.fwix$/);
      const words = command
        .trim()
        .split(' ')
        .slice(3)
        .map((word) => word.replaceAll("'", ''));
      const retry = await build(words, ENV);
      assert.equal(retry.code, 1);
      assert.match(retry.stderr, /c\.csv, row 2: the column "note" holds a password or key/);
      assertNoFile();
    }
  });
});

describe('columns that look personal', T, () => {
  const CUSTOMERS = 'id,name,phone number,email\n1,Ann,555,a@example.com\n';

  test('the build stops before any row is read, and gives both commands to copy', async () => {
    // A row that cannot even be decoded: nobody has looked at it.
    write('c.csv', Buffer.concat([Buffer.from(CUSTOMERS), Buffer.of(0xe9, 0x0a)]));
    const run = await build(['c.csv', '--key', 'id', '--out', 'c.fwix'], { npm_command: 'exec' });
    assert.equal(run.code, 1);
    assert.match(run.stderr, /^These columns look like personal data: phone number, email\n/);
    assert.ok(run.stderr.includes('\n  npx foliwake index build c.csv --key id --columns id,name --out c.fwix\n'));
    const all = "--key id --columns 'id,name,phone number,email' --out c.fwix\n";
    assert.ok(run.stderr.endsWith(`  npx foliwake index build c.csv ${all}`), run.stderr);
    assert.deepEqual(readdirSync(folder), ['c.csv']);
  });

  test('one that is named in --columns goes in; the key alone does not name it', async () => {
    write('c.csv', CUSTOMERS);
    const named = await build(['c.csv', '--key', 'id', '--columns', 'phone number', '--out', 'c.fwix']);
    assert.equal(named.code, 0, named.stderr);
    assert.match(named.stdout, /^These 2 columns become public: id, phone number\n/);
    const key = await build(['c.csv', '--key', 'email', '--columns', 'name', '--out', 'e.fwix']);
    assert.match(key.stderr, /^This column looks like personal data: email\n[^]*choose another column for --key/);
  });
});

test('a new file follows the umask, and a file that is replaced keeps its permissions', T, async () => {
  write('t.csv', 'id\n1\n');
  const args = ['t.csv', '--key', 'id', '--out', 'x.fwix'];
  const modeOf = () => statSync(path.join(folder, 'x.fwix')).mode & 0o777;
  const before = process.umask(0o077);
  try {
    await build(args);
  } finally {
    process.umask(before);
  }
  assert.equal(modeOf(), 0o600);
  chmodSync(path.join(folder, 'x.fwix'), 0o664);
  assert.equal((await build(args)).code, 0);
  assert.equal(modeOf(), 0o664);
});

test('the two ways to build do not mix: exit status 2', T, async () => {
  const cases = [
    [['t.csv'], /--key <column>/],
    [['t.csv', '--key', 'id', '--dataset', 'd.json'], /leave out/],
    [['t.csv', '--columns', 'id', '--dataset', 'd.json', '--file', 'f'], /--columns goes with --key/],
    [['t.jsonl', '--key', 'id', '--format', 'jsonl'], /JSONL needs a dataset/],
  ];
  for (const [args, text] of cases) {
    const run = await build([...args, '--out', 'x.fwix']);
    assert.equal(run.code, 2);
    assert.match(run.stderr.replaceAll(/\s*›?\s+/g, ' '), text);
  }
});

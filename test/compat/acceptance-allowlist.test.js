// The allowlist of the acceptance harness (tools/compat/acceptance/allowlist.mjs) and the changed test
// expectations between two checkouts (tests.mjs, test-blocks.mjs): exact entries only, a test named or a reviewed
// change fingerprinted, deletions never allowed, new tests not differences.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { applyAllowlist, parseAllowlist } from '../../tools/compat/acceptance/allowlist.mjs';
import { testBlocks } from '../../tools/compat/acceptance/test-blocks.mjs';
import { testChanges } from '../../tools/compat/acceptance/tests.mjs';

const FILE = 'test/content/site-blocks.test.js';
const testDifference = (fields) => ({ site: '(engine)', kind: 'tests', key: FILE, test: null, ...fields });

test('a tests entry allows the named test or the fingerprinted change of its exact file, nothing else', () => {
  const differences = [
    testDifference({ test: 'a link in a list item', change: 'changed' }),
    testDifference({ test: 'an unrelated test', change: 'changed' }),
    testDifference({ change: 'changed', fingerprint: 'aaaaaaaaaaaaaaaa' }),
    testDifference({ change: 'changed', fingerprint: 'bbbbbbbbbbbbbbbb' }),
  ];
  const allowlist = parseAllowlist({
    entries: [
      { kind: 'tests', file: FILE, test: 'a link in a list item', reason: 'links in lists are valid' },
      { kind: 'tests', file: FILE, fingerprint: 'aaaaaaaaaaaaaaaa', reason: 'the shared fixture gains a link' },
    ],
  });
  const { allowed, failing, unused } = applyAllowlist(differences, allowlist);
  assert.deepEqual(
    allowed.map((d) => d.reason),
    ['links in lists are valid', 'the shared fixture gains a link'],
  );
  assert.deepEqual(
    failing.map((d) => d.test ?? d.fingerprint),
    ['an unrelated test', 'bbbbbbbbbbbbbbbb'],
  );
  assert.deepEqual(unused, []);
});

test('a deleted test or test file is never allowed', () => {
  const allowlist = parseAllowlist({ entries: [{ kind: 'tests', file: FILE, test: 'gone', reason: 'r' }] });
  const deleted = [testDifference({ test: 'gone', change: 'deleted' }), testDifference({ change: 'deleted' })];
  const { failing, unused } = applyAllowlist(deleted, allowlist);
  assert.equal(failing.length, 2);
  assert.equal(unused.length, 1);
});

test('only test expectations can be allowed: page HTML, diagnostics, signatures, records and fields cannot', () => {
  for (const kind of ['page', 'page.body', 'page.diagnostics', 'blocks.signature', 'release.record', 'fields']) {
    const entry = { kind, site: 's', key: 'a.md', reason: 'r' };
    assert.throws(() => parseAllowlist({ entries: [entry] }), /only test expectations|unknown key/, kind);
  }
  const page = { site: 's', kind: 'page', key: 'a.md', change: 'removed' };
  const tests = parseAllowlist({ entries: [{ kind: 'tests', file: 'a.md', test: 'a.md', reason: 'r' }] });
  assert.deepEqual(applyAllowlist([page], tests).failing, [page]);
});

test('an entry has exactly one valid selector, and matches by that selector only', () => {
  const entry = (fields) => ({ kind: 'tests', file: FILE, reason: 'r', ...fields });
  const refused = [
    entry({}),
    entry({ test: 't', fingerprint: 'aaaaaaaaaaaaaaaa' }),
    entry({ test: null, fingerprint: 'aaaaaaaaaaaaaaaa' }),
    entry({ test: '' }),
    entry({ fingerprint: 'not hex' }),
    entry({ fingerprint: null }),
  ];
  for (const raw of refused)
    assert.throws(() => parseAllowlist({ entries: [raw] }), /selector|"test"|"fingerprint"|exactly one/);
  assert.throws(() => parseAllowlist({ entries: [entry({ test: 't', site: 's' })] }), /unknown key/);
  assert.throws(() => parseAllowlist({ entries: [{ kind: 'tests', file: FILE, test: 't' }] }), /"reason"/);
  assert.throws(() => parseAllowlist({ entries: [{ kind: 'tests', test: 't', reason: 'r' }] }), /"file"/);
  const byPrint = parseAllowlist({ entries: [entry({ fingerprint: 'aaaaaaaaaaaaaaaa' })] });
  const other = testDifference({ change: 'changed', fingerprint: 'bbbbbbbbbbbbbbbb' });
  const named = testDifference({ test: 'x', change: 'changed', fingerprint: 'aaaaaaaaaaaaaaaa' });
  assert.deepEqual(applyAllowlist([other, named], byPrint).failing, [other, named]);
  assert.deepEqual(parseAllowlist({}), []);
});

test('a test file splits into named tests (with their describe) and the rest, printed without them', () => {
  const source = [
    "import x from 'x';",
    "test('one', () => {});",
    "describe('group', () => {",
    "  it('two', () => {});",
    "  test.skip('three', () => {});",
    '});',
    'for (const c of cases) test(`case ${c}`, () => {});',
  ].join('\n');
  const { tests, rest } = testBlocks('a.test.js', source);
  assert.deepEqual([...tests.keys()], ['one', 'group › two', 'group › three', '`case ${c}`']);
  assert.equal(rest, "import x from 'x';\ndescribe('group', () => {\n});\nfor (const c of cases)\n    __test__;\n");
  assert.equal(testBlocks('b.test.js', 'test(('), null);
});

test('the rest keeps literal contents whole; a new test and reformatting leave it unchanged', () => {
  const shared = (body) => `const PAGE = \`${body}\`;\ntest('a', () => {});\n`;
  const rest = (text) => testBlocks('a.test.js', text).rest;
  assert.notEqual(rest(shared('one\n\ntwo')), rest(shared('one\ntwo')));
  assert.notEqual(rest("const A = 'x  y';"), rest("const A = 'x y';"));
  assert.equal(rest(shared('one')), rest(`${shared('one')}\n\ntest('b', () => {});\n`));
  assert.equal(rest('const A = 1;'), rest('const   A =\n  1;  // why'));
  const awaited = (extra) => `describe('g', async () => {\n  await test('a', () => {});${extra}\n});`;
  assert.equal(rest(awaited('')), rest(awaited("\n  await test('b', () => {});")));
});

test('a line break that changes the meaning of a helper changes the rest (ASI after return)', () => {
  const rest = (text) => testBlocks('a.test.js', text).rest;
  assert.notEqual(rest('function expected() { return true; }'), rest('function expected() { return\ntrue; }'));
});

test('removing the await or void of a test changes that test', () => {
  const testOf = (text) => testBlocks('a.test.js', text).tests.get('a');
  const plain = "test('a', async () => {});";
  assert.notEqual(testOf(`await ${plain}`), testOf(plain));
  assert.notEqual(testOf(`void ${plain}`), testOf(plain));
  assert.equal(testOf(`await ${plain}`), `await ${plain.slice(0, -1)}`);
});

test('a test moved under a condition changes the rest: `if (c); test()` is not `if (c) test()`', () => {
  const rest = (text) => testBlocks('a.test.js', text).rest;
  assert.notEqual(rest("if (false); test('a', fn);"), rest("if (false) test('a', fn);"));
});

test('tests that share a name are refused: the file is compared whole', () => {
  const twice = "test('x', () => {});\ntest('x', () => {});\ntest('x #2', () => {});";
  assert.deepEqual(testBlocks('a.test.js', twice), { duplicates: ['x'] });
});

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000 });
}

const FILES = {
  'test/kept.test.js': "test('kept', () => { a(); });\ntest('changed', () => { b(); });\n",
  'test/deleted.test.js': "test('gone', () => {});\n",
  'test/fixtures/golden.json': '{"a":1}\n',
};

async function repositoryWithTests(dir) {
  const before = path.join(dir, 'before');
  await mkdir(path.join(before, 'test', 'fixtures'), { recursive: true });
  for (const [file, text] of Object.entries(FILES)) await writeFile(path.join(before, file), text);
  git(before, 'init', '-q');
  git(before, 'add', 'test');
  git(
    before,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    't',
  );
  const after = path.join(dir, 'after');
  git(before, 'worktree', 'add', '-q', '--detach', after);
  return { before, after };
}

test('changed tests, changed code outside tests, changed fixtures and deletions are differences', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-tests-'));
  try {
    const { before, after } = await repositoryWithTests(dir);
    const kept =
      "const helper = 1;\ntest('kept', () => { a(); });\ntest('changed', () => { c(); });\n\ntest('new', () => {});\n";
    await writeFile(path.join(after, 'test/kept.test.js'), kept);
    await unlink(path.join(after, 'test/deleted.test.js'));
    await writeFile(path.join(after, 'test/fixtures/golden.json'), '{"a":2}\n');
    await writeFile(path.join(after, 'test/new.test.js'), "test('new file', () => {});\n");
    const found = (await testChanges(before, after)).map((d) => [d.key, d.test, d.change, typeof d.fingerprint]);
    assert.deepEqual(found, [
      ['test/deleted.test.js', null, 'deleted', 'undefined'],
      ['test/fixtures/golden.json', null, 'changed', 'string'],
      ['test/kept.test.js', 'changed', 'changed', 'undefined'],
      ['test/kept.test.js', null, 'changed', 'string'],
    ]);
    await writeFile(path.join(before, 'test/kept.test.js'), 'dirty');
    await assert.rejects(testChanges(before, after), /uncommitted changes under test/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a new test in an existing file is not a difference', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-tests-'));
  try {
    const { before, after } = await repositoryWithTests(dir);
    await writeFile(path.join(after, 'test/kept.test.js'), `${FILES['test/kept.test.js']}\ntest('added', () => {});\n`);
    assert.deepEqual(await testChanges(before, after), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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
    testDifference({ change: 'changed', fingerprint: 'aaaa' }),
    testDifference({ change: 'changed', fingerprint: 'bbbb' }),
  ];
  const allowlist = parseAllowlist({
    entries: [
      { kind: 'tests', file: FILE, test: 'a link in a list item', reason: 'links in lists are valid' },
      { kind: 'tests', file: FILE, fingerprint: 'aaaa', reason: 'the shared fixture gains a link' },
    ],
  });
  const { allowed, failing, unused } = applyAllowlist(differences, allowlist);
  assert.deepEqual(
    allowed.map((d) => d.reason),
    ['links in lists are valid', 'the shared fixture gains a link'],
  );
  assert.deepEqual(
    failing.map((d) => d.test ?? d.fingerprint),
    ['an unrelated test', 'bbbb'],
  );
  assert.deepEqual(unused, []);
});

test('a deleted test or test file is never allowed', () => {
  const allowlist = parseAllowlist({ entries: [{ kind: 'tests', file: FILE, test: 'gone', reason: 'r' }] });
  const deleted = [testDifference({ test: 'gone', change: 'deleted' }), testDifference({ change: 'deleted' })];
  const { failing, unused } = applyAllowlist(deleted, allowlist);
  assert.equal(failing.length, 2);
  assert.equal(unused.length, 1);
  assert.throws(
    () => parseAllowlist({ entries: [{ kind: 'page', site: 's', key: 'a.md', change: 'deleted', reason: 'r' }] }),
    /deletion/,
  );
});

test('mandatory kinds need an exact site and key; only diagnostics with a code take a key glob', () => {
  const entry = (fields) => ({ reason: 'r', ...fields });
  assert.throws(() => parseAllowlist({ entries: [entry({ kind: 'page.body', site: '*', key: 'a.md' })] }), /"site"/);
  assert.throws(() => parseAllowlist({ entries: [entry({ kind: 'page.body', site: 's', key: '*' })] }), /glob/);
  assert.throws(() => parseAllowlist({ entries: [entry({ kind: 'blocks.signature', site: 's' })] }), /"key"/);
  const noCode = entry({ kind: 'page.diagnostics', site: 's', key: 'news/*' });
  assert.throws(() => parseAllowlist({ entries: [noCode] }), /glob/);
  assert.throws(() => parseAllowlist({ entries: [entry({ kind: 'tests', file: FILE })] }), /exactly one/);
  assert.throws(
    () => parseAllowlist({ entries: [entry({ kind: 'tests', file: FILE, test: 't', key: 'x' })] }),
    /"file"/,
  );
  assert.throws(() => parseAllowlist({ entries: [entry({ kind: 'page', site: 's', key: 'k', site_: 1 })] }), /unknown/);
  assert.throws(() => parseAllowlist({ entries: [{ kind: 'tests', file: FILE, test: 't' }] }), /"reason"/);
  assert.deepEqual(parseAllowlist({}), []);
});

test('diagnostics may be allowed by code over a key glob of one site; the rest fails', () => {
  const differences = [
    { site: 'lessons', kind: 'page.diagnostics', key: 'ge/a.md', change: 'added', code: 'REFERENCE_UNKNOWN' },
    { site: 'lessons', kind: 'page.diagnostics', key: 'ge/b.md', change: 'added', code: 'OTHER' },
    { site: 'other', kind: 'page.diagnostics', key: 'ge/c.md', change: 'added', code: 'REFERENCE_UNKNOWN' },
    { site: 'lessons', kind: 'page.body', key: 'ge/a.md', change: 'changed' },
  ];
  const allowlist = parseAllowlist({
    entries: [{ kind: 'page.diagnostics', site: 'lessons', key: 'ge/*', code: 'REFERENCE_UNKNOWN', reason: 'error' }],
  });
  const { allowed, failing } = applyAllowlist(differences, allowlist);
  assert.deepEqual(
    allowed.map((d) => d.key),
    ['ge/a.md'],
  );
  assert.deepEqual(
    failing.map((d) => `${d.site} ${d.kind} ${d.key}`),
    ['lessons page.diagnostics ge/b.md', 'other page.diagnostics ge/c.md', 'lessons page.body ge/a.md'],
  );
});

test('a test file splits into named tests (with their describe) and the rest', () => {
  const source = [
    "import x from 'x';",
    "test('one', () => {});",
    "describe('group', () => {",
    "  it('two', () => {});",
    "  test.skip('two', () => {});",
    '});',
    'for (const c of cases) test(`case ${c}`, () => {});',
  ].join('\n');
  const { tests, rest } = testBlocks('a.test.js', source);
  assert.deepEqual([...tests.keys()], ['one', 'group › two', 'group › two #2', '`case ${c}`']);
  assert.equal(rest, "import x from 'x';\ndescribe('group', () => {\n});\nfor (const c of cases) ;");
  assert.equal(testBlocks('b.test.js', 'test(('), null);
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

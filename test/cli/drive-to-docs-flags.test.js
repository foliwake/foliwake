// `foliwake drive to-docs` (and `drive stamp-ids`, `drive strip-ids`) flag rules: a dry run (no --commit, no --archive) is accepted, and --commit and
// --archive still need each other. An absent oclif boolean flag is undefined, not false (2026-11-20 pilot bug).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'src/cli/foliwake.js');
const FLAG_ERROR = '--commit and --archive go together';

function toDocs(...extra) {
  const args = ['drive', 'to-docs', '--file', '/nonexistent/lesson/ru.md', '--code', '/nonexistent/build'];
  const run = spawnSync(process.execPath, [CLI, ...args, '--out', '/nonexistent/out.docx', ...extra], {
    encoding: 'utf8',
    env: { ...process.env, FOLIWAKE_CONFIG: '' },
  });
  return `${run.stdout}${run.stderr}`;
}

test('a dry run without --commit and --archive passes the flag check', () => {
  assert.doesNotMatch(toDocs(), new RegExp(FLAG_ERROR));
});

test('--archive without --commit is refused', () => {
  assert.match(toDocs('--archive', '/tmp/archive'), new RegExp(FLAG_ERROR));
});

test('--commit without --archive is refused', () => {
  assert.match(toDocs('--commit'), new RegExp(FLAG_ERROR));
});

function tree(...extra) {
  const args = ['drive', 'to-docs', '--tree', '/nonexistent/Georgia', '--code', '/nonexistent/build', ...extra];
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, FOLIWAKE_CONFIG: '' } });
  return { output: `${run.stdout}${run.stderr}`, status: run.status };
}

test('--tree needs --mappings, and --upload needs --to', () => {
  assert.match(tree().output, /--tree needs --mappings/);
  assert.match(tree('--mappings', '/nonexistent/rules.json', '--upload').output, /--tree --upload needs --to/);
  assert.match(tree('--mappings', '/nonexistent/rules.json', '--to', 'x').output, /--to goes with --upload/);
});

test('--tree refuses the one-lesson flags (--commit, --archive, --doc, --folder) and --file', () => {
  assert.match(tree('--mappings', 'r.json', '--commit', '--archive', '/tmp/a').output, /do not apply/);
  assert.match(tree('--mappings', 'r.json', '--folder', 'x').output, /do not apply/);
  assert.match(tree('--file', '/nonexistent/ru.md').output, /--file|--tree/);
  assert.notEqual(tree('--file', '/nonexistent/ru.md').status, 0);
});

test('--path-prefix is a path such as /v2; --source-id goes with it; both go with --tree', () => {
  assert.match(tree('--mappings', 'r.json', '--path-prefix', 'v2').output, /write a path such as \/v2/);
  assert.match(tree('--mappings', 'r.json', '--path-prefix', '/v2/').output, /write a path such as \/v2/);
  assert.match(tree('--mappings', 'r.json', '--source-id', 'x').output, /--source-id goes with --path-prefix/);
  assert.match(toDocs('--path-prefix', '/v2'), /go with --tree/);
});

test('--site-url is an http(s) address', () => {
  assert.match(toDocs('--site-url', 'lessons.example.org'), /--site-url lessons\.example\.org: an http\(s\) address/);
  assert.match(tree('--mappings', 'r.json', '--site-url', 'ftp://x.example').output, /an http\(s\) address/);
});

function stampIds(...extra) {
  const run = spawnSync(process.execPath, [CLI, 'drive', 'stamp-ids', ...extra], { encoding: 'utf8', env: { ...process.env, FOLIWAKE_CONFIG: '', FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID: '' } });
  return { output: `${run.stdout}${run.stderr}`, status: run.status };
}

test('drive stamp-ids: exactly one of --manifest, --folder, --doc; --code; an OAuth client', () => {
  assert.match(stampIds('--code', '/nonexistent/build').output, /manifest|folder|doc/);
  assert.match(stampIds('--doc', 'x', '--folder', 'y', '--code', '/nonexistent/build').output, /cannot also be provided|--folder|--doc/);
  assert.match(stampIds('--doc', 'x').output, /required flag code/);
  const noClient = stampIds('--doc', 'x', '--code', '/nonexistent/build');
  assert.match(noClient.output, /FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID/);
  assert.equal(noClient.status, 2);
});

function stripIds(...extra) {
  const run = spawnSync(process.execPath, [CLI, 'drive', 'strip-ids', ...extra], { encoding: 'utf8', env: { ...process.env, FOLIWAKE_CONFIG: '', FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID: '' } });
  return { output: `${run.stdout}${run.stderr}`, status: run.status };
}

test('drive strip-ids: exactly one of --manifest, --folder, --doc; --code; an OAuth client', () => {
  assert.match(stripIds('--code', '/nonexistent/build').output, /manifest|folder|doc/);
  assert.match(stripIds('--doc', 'x', '--folder', 'y', '--code', '/nonexistent/build').output, /cannot also be provided|--folder|--doc/);
  assert.match(stripIds('--doc', 'x').output, /required flag code/);
  const noClient = stripIds('--doc', 'x', '--code', '/nonexistent/build');
  assert.match(noClient.output, /FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID/);
  assert.equal(noClient.status, 2);
});

test('--replace-content needs --doc, takes none of the upload or move flags; --if-revision goes with it', () => {
  assert.match(toDocs('--replace-content'), /--replace-content needs --doc/);
  assert.match(toDocs('--replace-content', '--doc', 'x', '--upload', '--folder', 'y'), /takes no --upload/);
  assert.match(toDocs('--replace-content', '--doc', 'x', '--accept-diff'), /takes no --upload, --commit/);
  assert.match(toDocs('--if-revision', 'r1'), /--if-revision goes with --replace-content/);
  assert.match(tree('--mappings', 'r.json', '--replace-content').output, /do not apply/);
  assert.match(tree('--mappings', 'r.json', '--if-revision', 'r1').output, /do not apply/);
});

// `foliwake source check` through the real launcher: every enabled snapshot source, one source with
// its listing, and a candidate given as --input; exit 1 when an entry or a connection fails.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

import { REPO, removeDir, tempDir } from './helpers.js';

const CLI = path.join(REPO, 'src/cli/foliwake.js');
let dir;

before(async () => {
  dir = await tempDir('probe-cli');
  await mkdir(path.join(dir, 'content'), { recursive: true });
  await mkdir(path.join(dir, 'ge', '1. Signals [signals]'), { recursive: true });
  await writeFile(
    path.join(dir, 'ge', '1. Signals [signals]', 'ru.md'),
    '---\nid: signals-ru\ntitle: Signals\n---\n\n# Signals\n',
  );
  const site = {
    id: 'a',
    code: { root: '.', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } }],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-never-${process.pid}` },
    stateDir: './state',
    liveHosts: ['a.localhost'],
    previewBaseHost: 'preview.a.localhost',
  };
  await writeFile(path.join(dir, 'foliwake.config.json'), JSON.stringify({ version: 1, sites: [site] }));
});
after(() => removeDir(dir));

async function cli(args) {
  const env = { ...process.env, NODE_NO_WARNINGS: '1' };
  delete env.FOLIWAKE_SERVER;
  const all = [CLI, 'source', 'check', ...args, '--config', path.join(dir, 'foliwake.config.json')];
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, all, { cwd: dir, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

const rules = [{ match: '{*}[{topic}]/{lang}.md', path: '/lessons/{topic}/{lang}' }];
const candidate = (extra = {}) => ({
  id: 'ge',
  plugin: 'local-markdown',
  owns: ['/lessons'],
  settings: { root: './ge' },
  mappings: rules,
  ...extra,
});

test('a candidate as --input with its listing: the address per file; nothing saved', async () => {
  const input = JSON.stringify({ site: 'a', candidate: candidate(), listing: {} });
  const text = await cli(['--input', input]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /1\. Signals \[signals\]\/ru\.md → \/lessons\/signals\/ru/);
  assert.match(text.stdout, /Owned paths that cover these addresses: \/lessons · no overlap/);
  const json = JSON.parse((await cli(['--input', input, '--json'])).stdout);
  assert.equal(json.layout.rows[0].pagePath, '/lessons/signals/ru');
});

test('a candidate with problems: printed by field, exit 1', async () => {
  const input = JSON.stringify({ site: 'a', candidate: candidate({ owns: ['=/'] }) });
  const out = await cli(['--input', input]);
  assert.equal(out.code, 1, out.stdout);
  assert.match(out.stdout, /sources\.ge\.owns: /);
});

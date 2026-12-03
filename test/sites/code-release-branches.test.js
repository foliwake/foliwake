// The site settings `code.deployBranch` and `code.buildPrefix` (src/sites/config.ts): the branches a commit CI
// names may come from (src/core/code/fetch-revision.ts). The deploy branch defaults to `code.defaultBranch`.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { ConfigError, loadProjectConfig, selectSite } from '../../dist/sites/config.js';

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-code-branches-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const site = (code = {}) => ({
  id: 'a',
  code: { root: '../a-frontend', repository: 'https://github.com/acme/a', ...code },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../a-content' } }],
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-a' },
  stateDir: './.foliwake/a',
  liveHosts: ['a.localhost'],
  previewBaseHost: 'preview.a.localhost',
});

async function load(entry) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(file, JSON.stringify({ version: 1, sites: [entry] }));
  return selectSite(await loadProjectConfig({ file, env: {} }), 'a');
}

test('the deploy branch defaults to the default branch; no build prefix', async () => {
  const plain = await load(site());
  assert.equal(plain.deployBranch, 'main');
  assert.equal(plain.buildPrefix, null);
  assert.equal((await load(site({ defaultBranch: 'trunk' }))).deployBranch, 'trunk');
  const built = await load(site({ deployBranch: 'release', buildPrefix: 'builds/' }));
  assert.equal(built.deployBranch, 'release');
  assert.equal(built.buildPrefix, 'builds/');
});

test('a deploy branch that is no branch name, or a prefix that is not one ref component, is refused', async () => {
  const refused = [
    [{ deployBranch: '' }, /"code.deployBranch" must be a branch name/],
    [{ deployBranch: '-x' }, /"code.deployBranch" must be a branch name/],
    [{ deployBranch: 'a..b' }, /"code.deployBranch" must be a branch name/],
    [{ buildPrefix: 'builds' }, /"code.buildPrefix" must be one ref component/],
    [{ buildPrefix: 'a/b/' }, /"code.buildPrefix" must be one ref component/],
    [{ buildPrefix: 'x.lock/' }, /"code.buildPrefix" must be one ref component/],
    [{ buildPrefix: 7 }, /"code.buildPrefix" must be one ref component/],
  ];
  for (const [code, pattern] of refused) {
    const error = await load(site(code)).then(
      () => null,
      (e) => e,
    );
    assert.ok(error instanceof ConfigError, `${JSON.stringify(code)}: ${error}`);
    assert.match(error.problems.join('\n'), pattern);
  }
});

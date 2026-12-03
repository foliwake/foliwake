// [REAL] Opt-in smoke test of the git-markdown connector against PUBLIC
// repositories on github.com and gitlab.com: anonymous only (no credential
// reference, empty environment, in-memory ledger), real address policy, no
// test seam. Skipped unless FOLIWAKE_GIT_MD_REAL=1 — the default suites never
// contact a real forge. Private repositories are NOT tested (UNVERIFIED).
//
// The repositories are not Foliwake content: the check is that the connector
// resolves, pins and lists through the engine acquisition, and that every
// Markdown file without front matter is reported explicitly
// (CONTENT_ID_INVALID) — never a network or protocol failure, never a silent
// omission. Hello-World has no `*.md` file: a complete empty discovery.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { checkSourceConnection, syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { installed, removeDir, tempDir } from './helpers.js';

const enabled = process.env.FOLIWAKE_GIT_MD_REAL === '1';
const dirs = [];
let registry;
before(async () => {
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
});
after(() => Promise.all(dirs.map(removeDir)));

const cases = [
  { name: 'github.com octocat/Hello-World', settings: { repository: 'https://github.com/octocat/Hello-World', branch: 'master' }, provider: 'github' },
  { name: 'gitlab.com gitlab-examples/docker', settings: { repository: 'https://gitlab.com/gitlab-examples/docker', branch: 'master' }, provider: 'gitlab' },
];

for (const c of cases) {
  test(`[REAL] git-markdown, anonymous: ${c.name}`, { skip: enabled ? false : 'set FOLIWAKE_GIT_MD_REAL=1 to run the public, anonymous smoke test', timeout: 180_000 }, async () => {
    const dir = await tempDir('real');
    dirs.push(dir);
    const site = makeSite({ dir, registry, sources: [{ id: 'docs', plugin: 'git-markdown', owns: ['/docs'], settings: c.settings }] });
    const options = { registry, env: {}, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: new HostLedger({ dir: null }), limits: { maxRequests: 60 } };
    await mkdir(path.join(dir, 'checks'));
    const check = await checkSourceConnection(site, 'docs', { ...options, scratchDir: path.join(dir, 'checks') });
    assert.equal(check.ok, true, JSON.stringify(check.diagnostics));
    assert.match(check.revision, /^[0-9a-f]{40}$/);
    const r = await syncSource(site, 'docs', options);
    assert.equal(r.acquisition?.provider, c.provider, `${r.code}: ${r.message}`);
    assert.equal(r.revision, check.revision);
    const errors = r.diagnostics.filter((d) => d.severity === 'error');
    assert.ok(errors.every((d) => d.code === 'CONTENT_ID_INVALID'), JSON.stringify(errors));
    if (errors.length === 0) assert.equal(r.status, 'selected', `${r.code}: ${r.message}`);
    else assert.equal(r.status, 'rejected');
    console.log(`# [REAL] ${c.name}: commit ${r.revision}, status ${r.status}, ${r.acquisition.entries} entries, ${r.acquisition.readable} readable, method ${r.acquisition.method}, ${r.acquisition.requests} requests, errors ${JSON.stringify(errors.map((d) => `${d.code} ${d.origin?.file ?? ''}`))}`);
  });
}

// Q4: path case. The binding keeps the configured path case (identity is never folded); this records how
// each forge answers a case variant of a public repository path (the engine never follows a redirect).
const variants = [
  { name: 'github.com OCTOCAT/hello-world', settings: { repository: 'https://github.com/OCTOCAT/hello-world', branch: 'master' }, canonical: 'https://github.com/octocat/Hello-World' },
  { name: 'gitlab.com GITLAB-EXAMPLES/Docker', settings: { repository: 'https://gitlab.com/GITLAB-EXAMPLES/Docker', branch: 'master' }, canonical: 'https://gitlab.com/gitlab-examples/docker' },
];
for (const c of variants) {
  test(`[REAL] path case variant: ${c.name}`, { skip: enabled ? false : 'set FOLIWAKE_GIT_MD_REAL=1 to run the public, anonymous smoke test', timeout: 120_000 }, async () => {
    const dir = await tempDir('real-case');
    dirs.push(dir);
    const site = makeSite({ dir, registry, sources: [{ id: 'docs', plugin: 'git-markdown', owns: ['/docs'], settings: c.settings }] });
    const base = { registry, env: {}, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: new HostLedger({ dir: null }), limits: { maxRequests: 20 } };
    await mkdir(path.join(dir, 'checks'));
    const variant = await checkSourceConnection(site, 'docs', { ...base, scratchDir: path.join(dir, 'checks') });
    assert.equal(variant.binding, c.settings.repository, 'the binding keeps the configured path case');
    assert.notEqual(variant.binding, c.canonical);
    if (!variant.ok) assert.ok(variant.diagnostics.length > 0 && variant.diagnostics[0].code.startsWith('SOURCE_'), 'an explicit failure, never a silent success');
    console.log(`# [REAL] case variant ${c.name}: ${variant.ok ? `resolves, commit ${variant.revision}` : `refused: ${variant.diagnostics.map((d) => `${d.code} ${d.message}`).join('; ')}`}`);
  });
}

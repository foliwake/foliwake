// [REAL] Opt-in smoke test against PUBLIC repositories on github.com and
// gitlab.com (anonymous, no credentials, low budgets). Skipped unless
// FOLIWAKE_ACQ_REAL=1 — the default suites never contact a real forge.
// It checks the real endpoint shapes the emulator imitates: ls-refs (v2),
// the Contents/trees/raw API and codeload (GitHub), the tree/blobs/archive
// API (GitLab), with the real address policy (no test seam) and a private
// ledger directory.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { readAllReadable, session } from './acquire-helpers.js';
import { removeDir, tempDir } from './helpers.js';

const enabled = process.env.FOLIWAKE_ACQ_REAL === '1';
const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));

const cases = [
  { name: 'github.com octocat/Hello-World (root), per-file', request: { kind: 'git', repository: 'https://github.com/octocat/Hello-World', ref: { kind: 'branch', name: 'master' }, subfolder: '' }, method: 'per-file' },
  { name: 'github.com octocat/Hello-World (root), archive via codeload', request: { kind: 'git', repository: 'https://github.com/octocat/Hello-World.git', ref: { kind: 'branch', name: 'master' }, subfolder: '' }, method: 'archive' },
  { name: 'gitlab.com gitlab-examples/docker (root), per-file', request: { kind: 'git', repository: 'https://gitlab.com/gitlab-examples/docker', ref: { kind: 'branch', name: 'master' }, subfolder: '' }, method: 'per-file' },
  { name: 'gitlab.com gitlab-examples/docker (root), archive', request: { kind: 'git', repository: 'https://gitlab.com/gitlab-examples/docker.git', ref: { kind: 'branch', name: 'master' }, subfolder: '' }, method: 'archive' },
];

for (const c of cases) {
  test(`[REAL] ${c.name}`, { skip: enabled ? false : 'set FOLIWAKE_ACQ_REAL=1 to run the public, anonymous smoke test', timeout: 120_000 }, async () => {
    const state = await tempDir('real');
    const ledgerDir = await tempDir('real-ledger');
    dirs.push(state, ledgerDir);
    const s = session({ seam: undefined }, { stateDir: state, request: c.request, ledger: new HostLedger({ dir: ledgerDir }), limits: { maxRequests: 50 }, maxDownloadBytes: 20 * 1024 * 1024, options: { method: c.method, idleMs: 30_000 } });
    const pin = await s.access.pin();
    assert.match(pin.commit, /^[0-9a-f]{40}$/);
    const entries = await s.access.entries();
    assert.ok(entries.length > 0);
    const read = await readAllReadable(s.access); // every byte re-hashed against its Git blob id
    assert.ok(Object.keys(read).length > 0);
    console.log(`# [REAL] ${c.name}: commit ${pin.commit}, tree ${pin.treeOid}, ${entries.length} entries, method ${s.session.report.method}, ${s.session.report.requests} requests, ${s.budget.downloaded} bytes`);
    await s.session.close();
  });
}

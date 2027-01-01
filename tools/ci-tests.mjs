#!/usr/bin/env node
// The fast test set that GitHub Actions runs on pull requests (.github/workflows/tests.yml): `pnpm test:ci`.
// It needs no store, no Docker, no browser and no network, and runs with FOLIWAKE_SKIP_STORE=1.
// The full suite (`pnpm test`, with `pnpm store:up`, Google Chrome and Docker) still runs locally before merges.
//
//   node tools/ci-tests.mjs              run the set through tools/test-run.mjs
//   node tools/ci-tests.mjs --list       print the files of the set, one per line
//   node tools/ci-tests.mjs <args>       other arguments go to node --test (e.g. --test-shard=1/2)
//
// Every folder under test/ is in the set unless it is excluded below with a reason, so a new folder or file
// joins the set by default. Inside the set, single files are excluded with a reason. Times are the summed
// test durations of one local run (2026-12-02, FOLIWAKE_SKIP_STORE=1).
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Folders not in the set: what they need, or why they are too slow for it. */
const EXCLUDED_FOLDERS = {
  acceptance: 'owner demos: real CLI, store and Google Chrome',
  'admin-ui': 'dashboard screens in Google Chrome; the rest needs the store',
  browser: 'Google Chrome',
  build: 'builds packages and images, ~390 s',
  cli: 'two Drive tool files, ~80 s',
  deploy: 'Docker and forced-command servers, ~100 s',
  docker: 'the Docker daemon',
  fixtures: 'test data, no tests',
  helpers: 'shared helpers, no tests',
  integration: 'Google Chrome, Varnish in Docker, real servers, ~220 s',
  packages: 'Google Chrome and a Next.js production build',
  server: 'one-port servers and Chrome (origin-browser), ~130 s',
  types: 'negative type checks, run by pnpm typecheck',
  'workers-runtime': 'the pinned Wrangler and the Workers runtime; a job of its own in tests.yml',
};

/** Files inside the set's folders that are left out. */
const EXCLUDED_FILES = {
  'test/blocks/block-kit.test.js': 'Google Chrome (through test/browser/setup.js)',
  'test/blocks/catalog-nav-browser.test.js': 'Google Chrome',
  'test/blocks/language-switcher-browser.test.js': 'Google Chrome',
  'test/blocks/starter-blocks-browser.test.js': 'Google Chrome',
  'test/compat/acceptance-collect.test.js': 'Google Chrome (readFields of the acceptance harness)',
  'test/history/names-browser.test.js': 'Google Chrome',
  'test/review/vcl-permissions.test.js': 'Docker (Varnish)',
  'test/review/vcl-linux-uid.test.js': 'Docker (Varnish)',
  'test/core/authors-view.test.js': 'wall-clock budget (repeat view <= 300 ms), flaky on shared runners',
  'test/origin-streaming/asset-streams.test.js':
    'memory budget that depends on GC timing (78.6 MiB > 64 once, Linux, Node 24)',
  // Slow: 15 s or more each.
  'test/plugins/google-drive-markdown/deferral.test.js': 'slow, ~58 s',
  'test/admin/hardening.test.js': 'slow, ~36 s',
  'test/core/read-operations.test.js': 'slow, ~36 s',
  'test/admin/admin-api.test.js': 'slow, ~32 s',
  'test/publish/review-binding.test.js': 'slow, ~28 s',
  'test/admin/sources.test.js': 'slow, ~26 s',
  'test/core/config-file.test.js': 'slow, ~25 s',
  'test/publish/site-blocks-publish.test.js': 'slow, ~24 s',
  'test/publish/migration.test.js': 'slow, ~22 s',
  'test/templates/publication.test.js': 'slow, ~20 s',
  'test/publish/code-releases.test.js': 'slow, ~20 s',
  'test/core/command-line.test.js': 'slow, ~20 s',
  'test/publish/sections-publish.test.js': 'slow, ~20 s',
  'test/plugins/git-markdown/art-keys-sync.test.js': 'slow, ~19 s',
  'test/review/recover-concurrent-state.test.js': 'slow, ~18 s',
  'test/http/device-flow.test.js': 'slow, ~18 s',
  'test/plugins/google-docs/question-sync.test.js': 'slow, ~18 s',
  'test/publish/preview-preserve.test.js': 'slow, ~18 s',
  'test/create/create.test.js': 'slow, ~18 s',
  'test/publish/response-cache.test.js': 'slow, ~16 s',
  'test/observability/trace-link-server.test.js': 'slow, ~15 s',
  'test/review/readonly-no-bucket-create.test.js': 'slow, ~15 s',
  'test/tools/linux-test-runner.test.js': 'slow, ~15 s, and needs rsync',
};

function testFilesUnder(dir) {
  const entries = readdirSync(path.join(ROOT, dir), { withFileTypes: true });
  return entries.flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFilesUnder(relative);
    return entry.name.endsWith('.test.js') ? [relative] : [];
  });
}

function includedFolders() {
  const folders = readdirSync(path.join(ROOT, 'test'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  return folders.filter((name) => !(name in EXCLUDED_FOLDERS));
}

export function ciTestFiles() {
  const files = includedFolders().flatMap((name) => testFilesUnder(`test/${name}`));
  const missing = Object.keys(EXCLUDED_FILES).filter((file) => !files.includes(file));
  if (missing.length > 0)
    throw new Error(`tools/ci-tests.mjs excludes files that are not in the set: ${missing.join(', ')}`);
  return files.filter((file) => !(file in EXCLUDED_FILES)).sort();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const files = ciTestFiles();
  if (args.includes('--list')) {
    console.log(files.join('\n'));
    process.exit(0);
  }
  console.log(`# ci-tests: ${files.length} files; FOLIWAKE_SKIP_STORE=1`);
  const run = spawnSync(process.execPath, [path.join(ROOT, 'tools/test-run.mjs'), ...args, ...files], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, FOLIWAKE_SKIP_STORE: '1' },
  });
  process.exit(run.status ?? 1);
}

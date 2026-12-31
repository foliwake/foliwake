// Explicit isolation of the shared host rate ledger for every test process
// (O-6). Every test file imports this module, directly or
// through its directory's helpers.js (test/tools/ledger-isolation.test.js
// enforces it), so a direct `node --test test/...` run never reaches the
// per-user hosts.db either: unless the run already chose a location
// (tools/test-run.mjs sets FOLIWAKE_HOST_LEDGER_DIR), the process gets a
// fresh temporary ledger directory, removed when it exits. Subprocesses the
// test starts (the CLI, a dashboard server) inherit it. Production code
// does not detect tests. FOLIWAKE_TEST_NO_LEDGER_ISOLATION=1 disables it —
// only for the negative control in ledger-isolation.test.js.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.FOLIWAKE_HOST_LEDGER_DIR && process.env.FOLIWAKE_TEST_NO_LEDGER_ISOLATION !== '1') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-test-ledger-'));
  process.env.FOLIWAKE_HOST_LEDGER_DIR = dir;
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
}

// Likewise the CLI's sign-ins (servers.json, credentials.json): never the person's own
// ~/.config/foliwake, so a test CLI never calls a server they signed in to.
if (!process.env.FOLIWAKE_CONFIG_DIR) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-test-cli-'));
  process.env.FOLIWAKE_CONFIG_DIR = dir;
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
}

// And stored credentials (src/credentials/file-backend.ts): never a real credentials folder that a
// FOLIWAKE_DATA_DIR of the person's shell would point at; a fresh empty one per test process.
if (!process.env.FOLIWAKE_CREDENTIALS_DIR) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-test-credentials-'));
  process.env.FOLIWAKE_CREDENTIALS_DIR = path.join(dir, 'credentials');
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
}

// And no server of a test asks GitHub for engine releases, however long it runs.
process.env.FOLIWAKE_NO_UPDATE_CHECK ??= '1';

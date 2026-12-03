// The contract of core over HTTP (core-contract/): written from the router, kept equal to it, and what the
// installed open CLI (@foliwake/cli) calls is still there.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { CORE_API, procedureManifest } from '../../dist/core/contract.js';
import { coreRouter } from '../../dist/core/router.js';
import { CONTRACT_DIR, contractFiles } from '../../tools/core-contract.mjs';

const readContract = async (name) => readFile(path.join(CONTRACT_DIR, name), 'utf8');

test('the manifest lists every procedure of the router with its kind', async () => {
  const manifest = JSON.parse(await readContract('manifest.json'));
  const fromRouter = Object.fromEntries(
    Object.entries(coreRouter._def.procedures).map(([name, procedure]) => [name, procedure._def.type]),
  );
  assert.deepEqual(manifest.procedures, fromRouter);
  assert.deepEqual(procedureManifest(), fromRouter);
  assert.equal(manifest.api, CORE_API);
  assert.match(manifest.digest, /^[0-9a-f]{16}$/);
});

test('core-contract/ is what the router gives now (pnpm core:contract writes it)', async () => {
  for (const [name, text] of Object.entries(await contractFiles())) {
    assert.equal(await readContract(name), text, `core-contract/${name} is out of date: run pnpm core:contract`);
  }
});

test('the error list names the categories and codes core raises', async () => {
  const errors = JSON.parse(await readContract('errors.json'));
  assert.deepEqual(errors.categories.slice(0, 2), ['invalid', 'refused']);
  for (const code of ['INVALID_INPUT', 'SITE_UNKNOWN', 'TOKEN_INVALID', 'PROCEDURE_UNKNOWN', 'SERVER_UNREACHABLE']) {
    assert.ok(errors.codes[code], code);
  }
});

test('every procedure the installed @foliwake/cli calls is in the router, with the same kind', async () => {
  // The open CLI's contract (@foliwake/core-contract, a dependency of @foliwake/cli); the router may only add.
  const cli = createRequire(import.meta.url).resolve('@foliwake/cli/package.json');
  const contract = createRequire(cli).resolve('@foliwake/core-contract');
  const { CORE_API: cliApi, PROCEDURES } = await import(pathToFileURL(contract).href);
  assert.equal(cliApi, CORE_API);
  const router = procedureManifest();
  const missing = Object.entries(PROCEDURES).filter(([name, kind]) => router[name] !== kind);
  assert.deepEqual(missing, []);
});

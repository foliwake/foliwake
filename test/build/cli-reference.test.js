// website/reference/cli.md is generated from the commands; a command that changes must regenerate it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { REFERENCE, renderReference } from '../../tools/cli-reference.mjs';

test('website/reference/cli.md is up to date (regenerate with `pnpm cli:reference`)', async () => {
  const current = readFileSync(REFERENCE, 'utf8');
  assert.equal(await renderReference(current), current);
});

test('every command has its full section; the server processes have their own; nothing is left unmigrated', () => {
  const text = readFileSync(REFERENCE, 'utf8');
  const processes = text.slice(text.indexOf('<!-- processes -->'));
  const commands = text.slice(text.indexOf('<!-- commands -->'), text.indexOf('<!-- commandsstop -->'));
  for (const command of ['page check', 'code prepare', 'code release', 'code rollback', 'branch update', 'branch delete', 'branch bootstrap', 'site adopt', 'source adopt-pages', 'preview', 'publish', 'project preview', 'site create', 'whoami']) assert.ok(commands.includes(`### \`foliwake ${command}\``), command);
  for (const command of ['dev', 'serve', 'admin', 'integration serve', 'api serve']) {
    assert.ok(processes.includes(`### \`foliwake ${command}\``), command);
    assert.ok(!commands.includes(`### \`foliwake ${command}\``), command);
  }
  assert.doesNotMatch(text, /not-migrated|Not yet migrated|code promote|accept-ownership/);
});

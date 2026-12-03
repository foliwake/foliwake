// The commands of the site database, as an operator runs them on the server.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { hostedServer } from './sites-database-helpers.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');

function run(args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: result.status, out: result.stdout, err: result.stderr, json: () => JSON.parse(result.stdout) };
}

test('show, set at a revision, edit, history', async () => {
  const { file } = await hostedServer();
  const shown = run(['site', 'show', '--config', file, '--site', 'gadget', '--json']).json();
  assert.equal(shown.revision, 1);
  assert.equal(shown.entry.media.resize, 'cdn');
  const set = run(['site', 'set', '--config', file, '--site', 'gadget', 'previewTokenEnv', 'GADGET_TOKEN_2']);
  assert.equal(set.status, 0, set.err);
  assert.match(set.out, /revision 2/);
  const stale = run(['site', 'set', '--config', file, '--site', 'gadget', 'previewTokenEnv', 'GADGET_TOKEN_3', '--expect', '1']);
  assert.equal(stale.status, 1);
  assert.match(stale.err, /SITE_CONFLICT/);
  const edited = run(['site', 'edit', '--config', file, '--site', 'gadget'], { VISUAL: '', EDITOR: `${process.execPath} -e "const f=process.argv[1];const fs=require('fs');const e=JSON.parse(fs.readFileSync(f,'utf8'));e.media={resize:'engine'};fs.writeFileSync(f,JSON.stringify(e))"` });
  assert.equal(edited.status, 0, edited.err);
  assert.match(edited.out, /revision 3/);
  const history = run(['site', 'history', '--config', file, '--site', 'gadget', '--json']).json();
  assert.deepEqual(history.revisions.map((each) => [each.revision, each.action, each.changed]), [[3, 'update', ['media']], [2, 'update', ['previewTokenEnv']], [1, 'create', history.revisions[2].changed]]);
});

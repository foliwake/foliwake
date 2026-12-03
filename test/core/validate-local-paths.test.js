// content.validate on this computer (`foliwake page check` in a project folder): page paths in the
// diagnostics' text stay readable; a runtime that answers over HTTP still hides every absolute path.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';

const dirs = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function project() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-local-paths-'));
  dirs.push(dir);
  await mkdir(path.join(dir, 'content'));
  const page = (id) => `---\nid: ${id}\npath: /docs/intro\ntitle: Intro\n---\n\n# Intro\n`;
  await writeFile(path.join(dir, 'content', 'a.md'), page('a'));
  await writeFile(path.join(dir, 'content', 'b.md'), page('b'));
  const sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }];
  const config = { version: 1, sites: [{ id: 'local', code: { root: '.' }, sources }] };
  await writeFile(path.join(dir, 'foliwake.config.json'), JSON.stringify(config));
  return path.join(dir, 'foliwake.config.json');
}

async function messages(configFile, local) {
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  if (local) runtime.answersStayLocal = true;
  try {
    const result = await createOperatorCaller(runtime).content.validate({ site: 'local', input: { kind: 'workspace' } });
    return result.diagnostics.filter((d) => d.code === 'CONTENT_PATH_DUPLICATE').map((d) => d.message);
  } finally {
    await closeCore(runtime);
  }
}

test('local answers keep page paths; answers over HTTP hide them', async () => {
  const file = await project();
  const local = await messages(file, true);
  assert.ok(local.length > 0);
  for (const message of local) assert.match(message, /Page path "\/docs\/intro"/);
  for (const message of await messages(file, false)) assert.doesNotMatch(message, /"\/docs\/intro"/);
});

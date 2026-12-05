// The first run of the dashboard (#27): an installation without sites is the first-run state, not a
// broken file; a server that creates its sites says so and serves the `sites.create` ID rule; a
// `cli-push` source reports whether anything was pushed to it, and says how pages arrive instead of
// naming a server folder that does not exist yet.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'node:test';

import { NOTHING_PUSHED, createPlugin } from '../../dist/sources/cli-push/index.js';
import { signIn, sourcesSite, startAdmin, tempProject, writeConfig } from './helpers.js';

const addresses = { liveDomain: 'live.example', previewDomain: 'preview.example' };
const provisioning = {
  sitesDir: 'sites',
  stateDir: 'state',
  storage: { endpoint: 'https://s3.example', bucket: 'foliwake-{org}-{site}', createBucket: true },
};

async function withAdmin(config, run) {
  const project = await tempProject(['pushy']);
  await writeConfig(project.file, config);
  const admin = await startAdmin(project.file);
  try {
    await run(await signIn(admin), project);
  } finally {
    await admin.stop();
    await rm(project.dir, { recursive: true, force: true });
  }
}

describe('first run', () => {
  test('an empty list of sites is the first run: no problem is reported', async () => {
    await withAdmin({ version: 1, sites: [] }, async (client) => {
      const res = await client.get('/api/project');
      assert.equal(res.status, 200, res.text);
      assert.deepEqual([res.json.sites, res.json.problems, res.json.createsSites], [[], [], false]);
    });
  });

  test('a file without a list of sites is still a problem', async () => {
    await withAdmin({ version: 1 }, async (client) => {
      assert.deepEqual((await client.get('/api/project')).json.problems, ['"sites" must be a list']);
    });
  });

  test('a server that creates its sites says so and serves the stricter ID rule of sites.create', async () => {
    await withAdmin({ version: 1, addresses, provisioning, sites: [] }, async (client) => {
      const project = await client.get('/api/project');
      assert.deepEqual([project.json.problems, project.json.createsSites], [[], true]);
      const rules = (await client.get('/api/site-id-rules')).json;
      assert.deepEqual(
        [rules.created, rules.maxLength, rules.pattern],
        [true, 12, '^(?=.{1,12}$)[a-z](?:-?[a-z0-9])*$'],
      );
      assert.match(rules.summary, /^Up to 12 characters: .* starts with a letter/);
    });
  });
});

describe('a cli-push source before and after its first push', () => {
  const pushSource = { id: 'content', plugin: 'cli-push', owns: ['/'], settings: { root: './pushed/content/current' } };

  test('`pushed` is false until the folder of current pages exists, then true', async () => {
    await withAdmin({ version: 1, sites: [sourcesSite('pushy', [pushSource])] }, async (client, project) => {
      const before = (await client.get('/api/sites/pushy')).json.sources[0];
      assert.equal(before.pushed, false);
      await mkdir(path.join(project.dir, 'pushed', 'content', 'current'), { recursive: true });
      await writeFile(
        path.join(project.dir, 'pushed', 'content', 'current', 'index.md'),
        '---\nid: home\n---\n# Home\n',
      );
      assert.equal((await client.get('/api/sites/pushy')).json.sources[0].pushed, true);
    });
  });

  test('other plugins carry no `pushed`', async () => {
    const folder = { id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content-pushy' } };
    await withAdmin({ version: 1, sites: [sourcesSite('pushy', [folder])] }, async (client) => {
      assert.equal('pushed' in (await client.get('/api/sites/pushy')).json.sources[0], false);
    });
  });

  test('the plugin says how pages arrive, not which server folder is missing', async () => {
    const root = path.join(import.meta.dirname, 'no-such-push', 'current');
    const session = await createPlugin().create({ root }, { sourceId: 'content' });
    const op = { signal: new AbortController().signal, deadline: Date.now() + 10_000, limits: {}, scratchDir: '' };
    const check = await session.checkConnection(op);
    assert.equal(check.ok, false);
    assert.equal(check.diagnostics[0].message, NOTHING_PUSHED);
    assert.match(NOTHING_PUSHED, /run `foliwake preview` in the project folder/);
    await assert.rejects(session.beginScan({ kind: 'all' }, op), { message: NOTHING_PUSHED });
  });
});

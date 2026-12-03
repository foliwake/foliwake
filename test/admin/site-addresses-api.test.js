// Managed site addresses in the admin API and the CLI: `foliwake site list`
// and the dashboard API report the same resolved addresses; the preview route
// resolves drafts without writing; site saves report restarts by effective
// hosts; refused saves leave the file byte-identical.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { CLI, ROOT, folderSite, signIn, startAdmin, tempProject, writeConfig } from './helpers.js';

const ADDRESSES = { liveDomain: 'live.foliwake.test', previewDomain: 'preview.foliwake.test' };
let project;
let admin;
let api;

const managed = (id, extra = {}) => {
  const s = folderSite(id, { endpoint: 'http://127.0.0.1:1', ...extra });
  delete s.liveHosts;
  delete s.previewBaseHost;
  return { ...s, ...extra };
};

before(async () => {
  project = await tempProject(['ultra', 'gadget', 'old']);
  await writeConfig(project.file, {
    version: 1,
    addresses: ADDRESSES,
    sites: [
      managed('ultra', { liveAliases: ['demo.foliwake.test'] }),
      managed('gadget', { liveHosts: ['www.gadget.test'], liveUrl: 'https://www.gadget.test' }),
      folderSite('old', { endpoint: 'http://127.0.0.1:1', liveHosts: ['old.example.test'], previewBaseHost: 'preview.old.example.test', branchHostDomain: 'example.test' }),
    ],
  });
  admin = await startAdmin(project.file);
  api = await signIn(admin);
});

after(async () => {
  await admin?.stop();
  if (project) await rm(project.dir, { recursive: true, force: true });
});

describe('managed addresses: admin API and CLI', () => {
  test('CLI `site list --json` and GET /api/project report the same resolved addresses', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [CLI, 'site', 'list', '--json', '--config', project.file], { cwd: ROOT });
    const cli = JSON.parse(stdout).sites;
    const view = (await api.get('/api/project')).json;
    assert.deepEqual(view.addresses, ADDRESSES);
    for (const row of cli) {
      const site = view.sites.find((s) => s.id === row.id);
      assert.deepEqual(site.addresses.liveHosts, row.liveHosts, row.id);
      assert.equal(site.addresses.previewBaseHost, row.previewBaseHost, row.id);
      assert.equal(site.addresses.liveUrl ?? '-', row.liveUrl, row.id);
      assert.equal(site.addresses.previewUrl ?? '-', row.previewUrl, row.id);
      assert.equal(site.addresses.branchUrlPattern ?? '-', row.branchUrls, row.id);
    }
    const byId = Object.fromEntries(view.sites.map((s) => [s.id, s.addresses]));
    assert.deepEqual(byId.ultra.liveHosts, ['ultra--default.live.foliwake.test', 'ultra.live.foliwake.test', 'demo.foliwake.test']);
    assert.equal(byId.gadget.liveUrl, 'https://www.gadget.test');
    assert.equal(byId.gadget.previewUrl, 'https://gadget.preview.foliwake.test');
    assert.equal(byId.old.branchUrlPattern, 'https://<branch>--old.example.test', 'explicit #44 branch domain kept');
    assert.equal(byId.old.liveUrl, null, 'no URL invented for an explicit site');
    assert.deepEqual(byId.ultra.remoteConfigExample, { version: 2, site: 'ultra', preview: { url: 'https://ultra.preview.foliwake.test' }, live: { url: 'https://ultra--default.live.foliwake.test' } });
  });

  test('POST /api/addresses/preview resolves a draft and writes nothing', async () => {
    const bytes = await readFile(project.file);
    const site = (await api.get('/api/sites/ultra')).json.raw;
    const r = await api.post('/api/addresses/preview', { siteId: 'ultra', site: { ...site, previewBaseHost: 'preview.ultra.example' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.site.previewBaseHost, 'preview.ultra.example');
    assert.equal(r.json.site.branchHostDomain, null, 'custom preview: no managed branch hosts');
    const clash = await api.post('/api/addresses/preview', { siteId: 'ultra', site: { ...site, liveAliases: ['www.gadget.test'] } });
    assert.equal(clash.json.valid, false);
    assert.match(JSON.stringify(clash.json), /assigned to both/);
    assert.deepEqual(await readFile(project.file), bytes);
  });

  test('a site save reports restarts by effective hosts; an invalid one is refused before writing', async () => {
    const { revision } = (await api.get('/api/project')).json;
    const raw = (await api.get('/api/sites/ultra')).json.raw;
    const bad = await api.put('/api/sites/ultra', { revision, site: { ...raw, liveAliases: ['gadget.preview.foliwake.test'] } });
    assert.equal(bad.status, 422, bad.text);
    assert.equal((await api.get('/api/project')).json.revision, revision, 'unchanged after the refusal');
    // Same effective hosts, written explicitly: no restart needed.
    const { liveAliases: _aliases, ...rest } = raw;
    const same = await api.put('/api/sites/ultra', { revision, site: { ...rest, liveHosts: ['ultra--default.live.foliwake.test', 'ultra.live.foliwake.test', 'demo.foliwake.test'], liveUrl: 'https://ultra--default.live.foliwake.test' } });
    assert.equal(same.status, 200, same.text);
    assert.deepEqual(same.json.restart.filter((r) => r.action === 'Restart serve'), []);
    // A custom preview host turns managed branch hosts off: that needs a restart.
    const next = (await api.get('/api/project')).json.revision;
    const custom = await api.put('/api/sites/ultra', { revision: next, site: { ...(await api.get('/api/sites/ultra')).json.raw, previewBaseHost: 'ultra.preview.foliwake.test' } });
    assert.equal(custom.status, 200, custom.text);
    assert.equal(custom.json.restart.filter((r) => r.action === 'Restart serve').length, 1);
  });
});

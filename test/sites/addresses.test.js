// Managed site addresses (src/sites/addresses.ts): installation-level
// `addresses` derive live / preview / branch addresses from the site ID;
// per-site keys override field by field; old explicit configurations resolve
// exactly as before and are never rewritten.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel } from '@foliwake/release-formats/branches';
import { addressDefaultsProblems, exampleBranchUrl, historyUrlOf, parseAddressDefaults, remoteConfigExample, resolveSiteAddresses, siteBranchUrlOf } from '../../dist/sites/addresses.js';
import { ConfigError, loadProjectConfig, parseProjectConfig } from '../../dist/sites/config.js';
import { parseRemoteConfig } from '../../dist/server/remote-config.js';
import { siteLinks } from '../../dist/sites/urls.js';

const MANAGED = { liveDomain: 'live.example.net', previewDomain: 'preview.example.net', scheme: 'https' };
const defaults = parseAddressDefaults(MANAGED);

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-addresses-'));
});
after(() => rm(dir, { recursive: true, force: true }));

const site = (id, overrides = {}) => ({
  id,
  code: { root: `../${id}-frontend`, repository: null },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `../${id}-content` } }],
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-${id}` },
  stateDir: `./.foliwake/${id}`,
  ...overrides,
});

async function write(config) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
  return file;
}
const load = async (config) => loadProjectConfig({ file: await write(config), env: {} });
async function problemsOf(config) {
  try {
    await load(config);
  } catch (error) {
    assert.ok(error instanceof ConfigError, error.stack);
    return error.problems.join('\n');
  }
  assert.fail('expected a ConfigError');
}

describe('resolver', () => {
  test('ultra and gadget derive distinct live / preview / branch addresses', () => {
    const ultra = resolveSiteAddresses({ id: 'ultra' }, defaults);
    const gadget = resolveSiteAddresses({ id: 'gadget' }, defaults);
    assert.ok(ultra.ok && gadget.ok);
    assert.deepEqual(ultra.addresses, {
      // The org form first, the old managed host as an alias.
      liveHosts: ['ultra--default.live.example.net', 'ultra.live.example.net'],
      previewBaseHost: 'ultra.preview.example.net',
      liveUrl: 'https://ultra--default.live.example.net',
      previewUrl: 'https://ultra.preview.example.net',
      branchHostDomain: 'preview.example.net',
      orgLabel: 'default',
      branchOrgLabel: 'default',
      mode: { live: 'managed', preview: 'managed', branch: 'managed' },
      branchUrlPattern: 'https://<branch>--ultra--default.preview.example.net',
      historyUrlPattern: null,
    });
    assert.equal(gadget.addresses.liveUrl, 'https://gadget--default.live.example.net');
    assert.equal(gadget.addresses.previewUrl, 'https://gadget.preview.example.net');
    assert.equal(gadget.addresses.branchUrlPattern, 'https://<branch>--gadget--default.preview.example.net');
    // Existing branch naming: readable name for feature/hero, hash fallback for a reserved slug.
    assert.equal(exampleBranchUrl(ultra.addresses, 'ultra'), 'https://feature-hero--ultra--default.preview.example.net/');
    const label = branchLabel('demo');
    assert.equal(siteBranchUrlOf(ultra.addresses, 'ultra', label, null), `https://${label.replace('--', '-')}--ultra--default.preview.example.net/`);
  });

  test('custom live domain with a managed preview; aliases; per-field precedence', () => {
    const custom = resolveSiteAddresses({ id: 'ultra', liveHosts: ['www.ultra.example'], liveUrl: 'https://www.ultra.example' }, defaults);
    assert.ok(custom.ok);
    assert.deepEqual(custom.addresses.liveHosts, ['www.ultra.example']);
    assert.equal(custom.addresses.liveUrl, 'https://www.ultra.example');
    assert.equal(custom.addresses.previewBaseHost, 'ultra.preview.example.net');
    assert.equal(custom.addresses.branchHostDomain, 'preview.example.net');
    assert.deepEqual(custom.addresses.mode, { live: 'custom', preview: 'managed', branch: 'managed' });
    // A custom live host without liveUrl gets no invented URL.
    assert.equal(resolveSiteAddresses({ id: 'ultra', liveHosts: ['www.ultra.example'] }, defaults).addresses.liveUrl, null);
    const alias = resolveSiteAddresses({ id: 'ultra', liveAliases: ['demo.example.net'] }, defaults);
    assert.deepEqual(alias.addresses.liveHosts, ['ultra--default.live.example.net', 'ultra.live.example.net', 'demo.example.net']);
    // Explicit public URL (a CDN) over a managed host.
    assert.equal(resolveSiteAddresses({ id: 'ultra', previewUrl: 'https://cdn-preview.example' }, defaults).addresses.previewUrl, 'https://cdn-preview.example');
    // Branch hosts off; custom preview host → no managed branch domain.
    assert.deepEqual(resolveSiteAddresses({ id: 'ultra', branchHostDomain: null }, defaults).addresses.mode.branch, 'off');
    const ownPreview = resolveSiteAddresses({ id: 'ultra', previewBaseHost: 'preview.ultra.example' }, defaults).addresses;
    assert.equal(ownPreview.branchHostDomain, null);
    assert.equal(ownPreview.previewUrl, null);
  });

  test('no defaults: nothing derived, keys required', () => {
    const r = resolveSiteAddresses({ id: 'ultra', liveHosts: ['a.example'], previewBaseHost: 'p.example' }, null);
    assert.ok(r.ok);
    assert.deepEqual(r.addresses, { liveHosts: ['a.example'], previewBaseHost: 'p.example', liveUrl: null, previewUrl: null, branchHostDomain: null, orgLabel: 'default', branchOrgLabel: null, mode: { live: 'custom', preview: 'custom', branch: 'off' }, branchUrlPattern: null, historyUrlPattern: null });
    const missing = resolveSiteAddresses({ id: 'ultra' }, null);
    assert.ok(!missing.ok);
    assert.match(missing.problems.join('\n'), /"liveHosts" must be a non-empty list/);
  });

  test('scheme http and localhost domains (local link mode keeps the listener port)', () => {
    const http = resolveSiteAddresses({ id: 'ultra' }, parseAddressDefaults({ liveDomain: 'live.lan', previewDomain: 'preview.lan', scheme: 'http' }));
    assert.equal(http.addresses.liveUrl, 'http://ultra--default.live.lan');
    const local = resolveSiteAddresses({ id: 'ultra' }, parseAddressDefaults({ liveDomain: 'live.localhost', previewDomain: 'preview.localhost' }));
    assert.equal(local.addresses.liveUrl, null);
    assert.equal(local.addresses.previewUrl, null);
    const links = siteLinks({ ...local.addresses, previewPort: 8081, originPort: 8080 });
    assert.equal(links.live.base, 'http://ultra--default.live.localhost:8080');
    assert.equal(links.preview.base, 'http://ultra.preview.localhost:8081');
  });

  test('invalid defaults and overlong / ill-formed derived hosts are refused, never truncated', () => {
    assert.deepEqual(addressDefaultsProblems(undefined), []);
    assert.match(addressDefaultsProblems('x').join(), /must be an object/);
    assert.match(addressDefaultsProblems({ liveDomain: 'Live.Example', previewDomain: 'p.example' }).join(), /"addresses.liveDomain" must be a lowercase host name/);
    assert.match(addressDefaultsProblems({ liveDomain: 'a.example', previewDomain: 'a.example' }).join(), /must differ/);
    assert.match(addressDefaultsProblems({ liveDomain: 'live.a.example', previewDomain: 'a.example' }).join(), /neither may be under the other/);
    assert.match(addressDefaultsProblems({ liveDomain: 'a.example', previewDomain: 'p.example', scheme: 'ftp' }).join(), /"addresses.scheme"/);
    assert.match(addressDefaultsProblems({ liveDomain: 'a.example', previewDomain: 'p.example', extra: 1 }).join(), /unknown key "addresses.extra"/);
    const long = `${'p'.repeat(60)}.${'q'.repeat(60)}.${'r'.repeat(60)}.example`;
    assert.match(addressDefaultsProblems({ liveDomain: 'a.example', previewDomain: long }).join(), /too long for branch hosts/);
    const r = resolveSiteAddresses({ id: 'driving-lessons' }, defaults);
    assert.ok(!r.ok);
    assert.match(r.problems.join(), /at most 12 characters.*"branchHostDomain": null/);
    assert.ok(resolveSiteAddresses({ id: 'driving-lessons', branchHostDomain: null }, defaults).ok);
    const deep = parseAddressDefaults({ liveDomain: `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'e'.repeat(50)}`, previewDomain: 'p.example' });
    assert.match(resolveSiteAddresses({ id: 'x'.repeat(40), branchHostDomain: null }, deep).problems.join(), /managed live host .* is not a valid host name/);
    assert.match(resolveSiteAddresses({ id: 'ultra', liveHosts: ['a.example'], liveAliases: ['b.example'] }, defaults).problems.join(), /only used with a managed live address/);
  });

  test('organisation in hosts: the site\'s org, the default one, and an org id that cannot be a host label', () => {
    const acme = resolveSiteAddresses({ id: 'ultra', org: 'acme' }, defaults).addresses;
    assert.deepEqual(acme.liveHosts, ['ultra--acme.live.example.net', 'ultra.live.example.net']);
    assert.equal(acme.branchUrlPattern, 'https://<branch>--ultra--acme.preview.example.net');
    const long = resolveSiteAddresses({ id: 'ultra', org: 'a-very-long-organisation' }, defaults).addresses;
    assert.equal(long.orgLabel, null);
    assert.deepEqual(long.liveHosts, ['ultra.live.example.net']);
    assert.equal(long.branchUrlPattern, 'https://<branch>--ultra.preview.example.net');
    // An explicit branchHostDomain prints the two-part form (its gateway may route only that); the origin serves both.
    const explicit = resolveSiteAddresses({ id: 'ultra', liveHosts: ['demo.example.net'], previewBaseHost: 'preview.example.net', branchHostDomain: 'example.net' }, null).addresses;
    assert.equal(explicit.branchOrgLabel, null);
    assert.equal(siteBranchUrlOf(explicit, 'ultra', branchLabel('berry-demo'), 'berry-demo'), 'https://berry-demo--ultra.example.net/');
  });

  test('optional historyDomain: release URLs only when configured, never truncated', () => {
    const withHistory = parseAddressDefaults({ ...MANAGED, historyDomain: 'history.example.net' });
    const ultra = resolveSiteAddresses({ id: 'ultra' }, withHistory).addresses;
    assert.equal(ultra.historyUrlPattern, 'https://r-<release>--ultra.history.example.net');
    const release = 'a'.repeat(32);
    assert.equal(historyUrlOf(ultra, release), `https://r-${release}--ultra.history.example.net/`);
    assert.equal(historyUrlOf(ultra, 'not-a-release'), null);
    assert.equal(resolveSiteAddresses({ id: 'ultra' }, defaults).addresses.historyUrlPattern, null, 'absent: no history URL');
    assert.equal(resolveSiteAddresses({ id: 'driving-lessons', branchHostDomain: null }, withHistory).addresses.historyUrlPattern, null, 'id over 12 chars: none');
    // Explicit (custom) sites get it too: it depends on the id only.
    assert.equal(resolveSiteAddresses({ id: 'ultra', liveHosts: ['a.example'], previewBaseHost: 'p.example' }, withHistory).addresses.historyUrlPattern, 'https://r-<release>--ultra.history.example.net');
    assert.match(addressDefaultsProblems({ ...MANAGED, historyDomain: 'History' }).join(), /"addresses.historyDomain" must be a lowercase host name/);
    assert.match(addressDefaultsProblems({ ...MANAGED, historyDomain: 'x.preview.example.net' }).join(), /"addresses.historyDomain" and "addresses.previewDomain" must differ/);
  });

  test('remote-development example agrees with the resolved addresses and parses', () => {
    const r = resolveSiteAddresses({ id: 'ultra' }, defaults).addresses;
    const example = remoteConfigExample(r, 'FOLIWAKE_PREVIEW_TOKEN', 'ultra');
    assert.deepEqual(parseRemoteConfig(JSON.stringify(example), 'preview'), { origin: 'https://ultra.preview.example.net', auth: { type: 'basic', username: 'preview', passwordEnv: 'FOLIWAKE_PREVIEW_TOKEN' } });
    assert.deepEqual(parseRemoteConfig(JSON.stringify(example), 'live'), { origin: 'https://ultra--default.live.example.net', auth: null });
  });
});

describe('loader', () => {
  test('managed ultra + gadget resolve through loadProjectConfig; the file is not rewritten', async () => {
    const file = await write({ version: 1, addresses: MANAGED, sites: [site('ultra'), site('gadget')] });
    const bytes = await readFile(file);
    const project = await loadProjectConfig({ file, env: {} });
    assert.deepEqual(project.addresses, MANAGED);
    const ultra = project.sites.get('ultra');
    const gadget = project.sites.get('gadget');
    assert.deepEqual(ultra.liveHosts, ['ultra--default.live.example.net', 'ultra.live.example.net']);
    assert.equal(ultra.previewBaseHost, 'ultra.preview.example.net');
    assert.equal(ultra.liveUrl, 'https://ultra--default.live.example.net');
    assert.equal(ultra.previewUrl, 'https://ultra.preview.example.net');
    assert.equal(ultra.branchHostDomain, 'preview.example.net');
    assert.deepEqual(ultra.previewBaseHosts, ['ultra.preview.example.net', 'gadget.preview.example.net']);
    assert.deepEqual(gadget.liveHosts, ['gadget--default.live.example.net', 'gadget.live.example.net']);
    assert.equal(gadget.branchHostDomain, 'preview.example.net');
    assert.deepEqual((await readFile(file)).compare(bytes), 0);
    // Dashboard links follow the same resolved values.
    assert.equal(siteLinks(ultra).preview.base, 'https://ultra.preview.example.net');
    assert.equal(siteLinks(ultra).live.base, 'https://ultra--default.live.example.net');
  });

  test('the hosted-demo explicit configuration resolves exactly as before (custom everywhere)', async () => {
    const explicit = {
      liveHosts: ['ultra.live.example.net', 'demo.example.net'],
      previewBaseHost: 'ultra.preview.example.net',
      previewUrl: 'https://ultra.preview.example.net',
      liveUrl: 'https://ultra.live.example.net',
      previewTokenEnv: 'FOLIWAKE_PREVIEW_TOKEN',
      branchHostDomain: 'preview.example.net',
    };
    const config = { version: 1, listeners: { livePort: 18180, previewPort: 18181 }, cache: { url: 'http://127.0.0.1:18290' }, sites: [site('ultra', explicit)] };
    const s = (await load(config)).sites.get('ultra');
    for (const [key, value] of Object.entries(explicit)) if (key !== 'previewTokenEnv') assert.deepEqual(s[key], value, key);
    assert.deepEqual(s.addresses.mode, { live: 'custom', preview: 'custom', branch: 'custom' });
    // The same entry under managed defaults is unchanged too: every key is an override.
    const managed = (await load({ ...config, addresses: MANAGED })).sites.get('ultra');
    for (const [key, value] of Object.entries(explicit)) if (key !== 'previewTokenEnv') assert.deepEqual(managed[key], value, key);
  });

  test('#44 branchHostDomain example.net keeps <branch>--ultra.example.net', async () => {
    const config = { version: 1, sites: [site('ultra', { liveHosts: ['demo.example.net'], previewBaseHost: 'preview.example.net', branchHostDomain: 'example.net', previewUrl: 'https://preview.example.net' })] };
    const s = (await load(config)).sites.get('ultra');
    assert.equal(s.branchHostDomain, 'example.net');
    assert.equal(s.addresses.branchUrlPattern, 'https://<branch>--ultra.example.net');
    assert.equal(s.liveUrl, null);
    // Adding installation defaults does not move it.
    const withDefaults = (await load({ ...config, addresses: { liveDomain: 'live.example.net', previewDomain: 'pv.example.net' } })).sites.get('ultra');
    assert.equal(withDefaults.branchHostDomain, 'example.net');
    assert.equal(withDefaults.previewBaseHost, 'preview.example.net');
  });

  test('without addresses, missing hosts fail with the old messages', async () => {
    const problems = await problemsOf({ version: 1, sites: [site('ultra')] });
    assert.match(problems, /sites\[0\] \(ultra\): "liveHosts" must be a non-empty list of host names/);
    assert.match(problems, /sites\[0\] \(ultra\): "previewBaseHost" must be a lowercase host name/);
    assert.match(await problemsOf({ version: 1, sites: [site('ultra', { liveHosts: ['a.example'], previewBaseHost: 'p.example', liveAliases: ['b.example'] })] }), /only used with a managed live address/);
    assert.match(await problemsOf({ version: 1, sites: [site('ultra', { liveHosts: ['a.example'], previewBaseHost: 'p.example', branchHostDomain: null })] }), /"branchHostDomain" must be a lowercase host name/);
  });

  test('collisions with custom hosts and other sites, branch-host form, overlong ids', async () => {
    assert.match(
      await problemsOf({ version: 1, addresses: MANAGED, sites: [site('ultra'), site('other', { liveHosts: ['ultra.live.example.net'], previewBaseHost: 'other-preview.example' })] }),
      /live host ultra\.live\.example\.net is assigned to both "ultra" and "other"/,
    );
    assert.match(await problemsOf({ version: 1, addresses: MANAGED, sites: [site('ultra'), site('gadget', { liveAliases: ['ultra.live.example.net'] })] }), /assigned to both/);
    assert.match(await problemsOf({ version: 1, addresses: MANAGED, sites: [site('ultra'), site('gadget', { previewBaseHost: 'ultra.preview.example.net' })] }), /overlaps preview host/);
    assert.match(await problemsOf({ version: 1, addresses: MANAGED, sites: [site('ultra', { liveAliases: ['x--gadget.preview.example.net'] })] }), /has the form of a branch host/);
    assert.match(await problemsOf({ version: 1, addresses: MANAGED, sites: [site('driving-lessons')] }), /at most 12 characters/);
    assert.match(await problemsOf({ version: 1, addresses: { liveDomain: 'x.example' }, sites: [site('ultra')] }), /"addresses.previewDomain" must be a lowercase host name/);
    assert.match(await problemsOf({ version: 1, addresses: MANAGED, sites: [site('ultra', { previewUrl: 'https://main--ultra.preview.example.net' })] }), /branch preview host/);
    // A long id is fine without branch hosts.
    const s = (await load({ version: 1, addresses: MANAGED, sites: [site('driving-lessons', { branchHostDomain: null })] })).sites.get('driving-lessons');
    assert.deepEqual(s.liveHosts, ['driving-lessons--default.live.example.net', 'driving-lessons.live.example.net']);
    assert.equal(s.branchHostDomain, null);
  });

  test('parseProjectConfig validates a candidate the same way (no second schema)', async () => {
    await assert.rejects(parseProjectConfig({ raw: { version: 1, addresses: { ...MANAGED, scheme: 'ftp' }, sites: [site('ultra')] }, file: path.join(dir, 'x.json'), env: {} }), /"addresses.scheme"/);
  });
});

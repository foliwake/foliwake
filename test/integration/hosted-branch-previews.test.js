// Hosted frontend branch previews on `<branch>--<site>.<domain>`: two sites on one preview
// listener, two branches with visibly different code over identical preview
// content, assets pinned to one code release, Basic auth on every host form,
// unknown / reserved / cross-site hosts, collisions with the hash-suffixed
// fallback, ordered deletion and revival, and live / plain preview unchanged.
// Real origin listeners, memory stores, real publishers and branch managers.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel, createBranchManager, siteBranchHostLabel, siteFallbackName } from '../../dist/branches/index.js';
import { startSitesOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { canonicalBytes, digestBytes, digestRecord, hexOf } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { putImmutable } from '../../dist/store/immutable.js';
import { createWorkspace } from './helpers.js';

const DOMAIN = 'foliwake.test';
const TOKEN = { ultra: 'hosted-branch-token-ultra-0123456789', other: 'hosted-branch-token-other-0123456789' };
const auth = (token) => ({ Authorization: `Basic ${Buffer.from(`preview:${token}`).toString('base64')}` });
const AUTH = auth(TOKEN.ultra);
const REV = (n) => `git:${String(n).repeat(40).slice(0, 40)}`;

function request(port, pathname, { host, headers = AUTH } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const codeIdsIn = (html) => [...new Set([...html.matchAll(/\/code\/(cd_[0-9a-f]+)\//g)].map((m) => m[1]))];
const codeUrlsIn = (html) => [...new Set([...html.matchAll(/(?:src|href)="(\/code\/[^"]+)"/g)].map((m) => m[1]))];
const mainOf = (html) => /<main>([\s\S]*)<\/main>/.exec(html)?.[1];

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return JSON.parse(result.body.toString('utf8'));
}

// A prepared code release derived from `baseCd` with a visibly different stylesheet.
async function prepareVariant(store, baseCd, marker) {
  const base = await readJson(store, `code-releases/${baseCd}.json`);
  const files = new Map();
  for (const file of Object.keys(base.files)) files.set(file, (await store.get(`code/${baseCd}/${file}`)).body);
  files.set('styles/styles.css', Buffer.concat([files.get('styles/styles.css'), Buffer.from(`\n:root { --brand: ${marker}; } /* ${marker} */\n`)]));
  const digests = {};
  for (const file of [...files.keys()].sort()) digests[file] = digestBytes(files.get(file));
  const record = { ...base, files: digests };
  const id = `cd_${hexOf(digestRecord(record))}`;
  for (const [file, bytes] of files) await putImmutable(store, `code/${id}/${file}`, bytes, 'application/octet-stream');
  await putImmutable(store, `code-releases/${id}.json`, canonicalBytes(record), 'application/json');
  return id;
}

describe('hosted branch previews <branch>--<site>.<domain>', () => {
  let workspace;
  const stores = {};
  const publishers = {};
  const managers = {};
  let preview;
  let liveOrigin;
  let liveCd;
  const cd = {};
  const bh = (name, site = 'ultra') => `${name}--${site}.${DOMAIN}`;

  before(async () => {
    workspace = await createWorkspace();
    for (const id of ['ultra', 'other']) {
      stores[id] = createMemoryStore();
      const dbPath = path.join(workspace.cwd, `.foliwake-${id}`, 'publisher.sqlite');
      publishers[id] = await createPublisher({ store: stores[id], dbPath, cwd: workspace.cwd, site: id, settleDelayMs: 5 });
      managers[id] = await createBranchManager({ store: stores[id], dbPath, defaultBranch: 'main' });
      for (const result of [await publishers[id].init({ requestedBy: 'test' }), await publishers[id].publish({ pages: ['home', 'questions'], requestedBy: 'test' })]) {
        assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
      }
    }
    assert.equal((await publishers.other.preview({ requestedBy: 'test' })).state, 'done');
    // Ultra's shared preview content: an unpublished draft.
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Draft one - can I study on the train?');
    assert.equal((await publishers.ultra.preview({ pages: ['questions'], requestedBy: 'test' })).state, 'done');
    liveCd = (await readJson(stores.ultra, `site-releases/${(await readJson(stores.ultra, 'refs/live.json')).site_release}.json`)).code_release;
    for (const [key, marker] of [['berry', 'plum-yellow'], ['berry2', 'plum-yellow-2'], ['green', 'green'], ['hero', 'hero'], ['hero2', 'hero-2'], ['fix', 'fix']]) cd[key] = await prepareVariant(stores.ultra, liveCd, marker);
    const sites = (channel) => [
      { id: 'ultra', store: stores.ultra, liveHosts: [`demo.${DOMAIN}`], previewBaseHost: `preview.${DOMAIN}`, branchHostDomain: DOMAIN, org: 'acme-company', authToken: channel === 'preview' ? TOKEN.ultra : null, defaultBranch: 'main' },
      { id: 'other', store: stores.other, liveHosts: [`other.${DOMAIN}`], previewBaseHost: `preview-other.${DOMAIN}`, branchHostDomain: DOMAIN, authToken: channel === 'preview' ? TOKEN.other : null, defaultBranch: 'main' },
    ];
    const p = await startSitesOrigin({ channel: 'preview', port: 0, sites: sites('preview'), log() {} });
    const l = await startSitesOrigin({ channel: 'live', port: 0, sites: sites('live'), log() {} });
    preview = { port: p.address().port, close: () => new Promise((resolve) => p.close(resolve)) };
    liveOrigin = { port: l.address().port, close: () => new Promise((resolve) => l.close(resolve)) };
  });

  after(async () => {
    for (const id of Object.keys(publishers)) {
      publishers[id].close();
      managers[id].close();
    }
    await preview?.close();
    await liveOrigin?.close();
    await workspace?.remove();
  });

  test('two branches, different frontend code, identical preview content; live and plain preview unchanged', async () => {
    const liveBefore = await request(liveOrigin.port, '/questions', { host: `demo.${DOMAIN}`, headers: {} });
    const plainBefore = await request(preview.port, '/questions', { host: `preview.${DOMAIN}` });
    for (const [branch, code, seq] of [['berry-demo', cd.berry, 100], ['feature/green', cd.green, 101]]) {
      const res = await managers.ultra.select({ branch, codeRelease: code, sourceRevision: REV(seq % 10), sequence: seq });
      assert.equal(res.state, 'done', JSON.stringify(res));
    }
    const berry = await request(preview.port, '/questions', { host: bh('berry-demo') });
    const green = await request(preview.port, '/questions', { host: bh('feature-green') });
    for (const [res, branch, code] of [[berry, 'berry-demo', cd.berry], [green, 'feature/green', cd.green]]) {
      assert.equal(res.status, 200, branch);
      assert.equal(res.headers['x-preview-branch'], branch);
      assert.equal(res.headers['x-code-release'], code);
      assert.equal(res.headers['x-foliwake-site'], 'ultra');
      assert.equal(res.headers['cache-control'], 'no-store, private');
      assert.equal(res.headers['x-robots-tag'], 'noindex');
      assert.deepEqual(codeIdsIn(res.text), [code], branch);
    }
    assert.equal(mainOf(berry.text), mainOf(green.text), 'identical preview content');
    assert.match(mainOf(berry.text), /Draft one - can I study on the train\?/);
    const css = await request(preview.port, `/code/${cd.berry}/styles/styles.css`, { host: bh('berry-demo') });
    assert.match(css.text, /plum-yellow/);
    // Feature-branch activity leaves live and the plain preview as they were.
    const liveAfter = await request(liveOrigin.port, '/questions', { host: `demo.${DOMAIN}`, headers: {} });
    const plainAfter = await request(preview.port, '/questions', { host: `preview.${DOMAIN}` });
    assert.equal(liveAfter.status, 200);
    assert.equal(liveAfter.text, liveBefore.text);
    assert.deepEqual(codeIdsIn(liveAfter.text), [liveCd]);
    assert.doesNotMatch(liveAfter.text, /Draft one/, 'preview content is not live');
    assert.equal(plainAfter.text, plainBefore.text);
    assert.equal(plainAfter.headers['x-code-release'], liveCd);
    // The label host of the existing scheme still serves the same branch.
    const labelHost = await request(preview.port, '/questions', { host: `${branchLabel('berry-demo')}.preview.${DOMAIN}` });
    assert.equal(labelHost.headers['x-code-release'], cd.berry);
  });

  test('a later push updates only its branch; each page pins all assets to one code release', async () => {
    assert.equal((await managers.ultra.select({ branch: 'berry-demo', codeRelease: cd.berry2, sourceRevision: REV(3), sequence: 102 })).state, 'done');
    const berry = await request(preview.port, '/questions', { host: bh('berry-demo') });
    const green = await request(preview.port, '/questions', { host: bh('feature-green') });
    assert.equal(berry.headers['x-code-release'], cd.berry2);
    assert.equal(green.headers['x-code-release'], cd.green, 'the other branch is unchanged');
    const urls = codeUrlsIn(berry.text);
    assert.ok(urls.length >= 2);
    for (const url of urls) {
      assert.ok(url.startsWith(`/code/${cd.berry2}/`), url);
      assert.equal((await request(preview.port, url, { host: bh('berry-demo') })).status, 200, url);
    }
    // Another branch's code is not loadable through this branch's host.
    assert.equal((await request(preview.port, `/code/${cd.green}/styles/styles.css`, { host: bh('berry-demo') })).status, 404);
  });

  test('missing or wrong credentials: 401 on every host form before any lookup; another site\'s token does not open ultra', async () => {
    const names = [bh('berry-demo'), bh(siteFallbackName(branchLabel('berry-demo'))), bh('nobody-owns-this'), bh('zz-00000000'), `preview.${DOMAIN}`];
    for (const name of names) {
      for (const [what, headers] of [['none', {}], ['wrong', auth('wrong-token-wrong-token-0123456789')], ['other site', auth(TOKEN.other)]]) {
        for (const pathname of ['/questions', `/code/${cd.berry2}/styles/styles.css`]) {
          const res = await request(preview.port, pathname, { host: name, headers });
          assert.equal(res.status, 401, `${what} ${name}${pathname}`);
          assert.match(res.headers['www-authenticate'] ?? '', /^Basic /);
          assert.equal(res.headers['x-preview-branch'], undefined);
          assert.doesNotMatch(res.text, /berry|Unknown branch|Draft/);
        }
      }
    }
  });

  test('unknown hosts reveal nothing: unknown site, reserved company form, deeper names, explicit names without "--"', async () => {
    // Reserved names (`www--ultra`) and 2-character names never parse as branch hosts either.
    for (const name of [bh('berry-demo', 'nosuchsite'), `berry-demo--ultra--other-org.${DOMAIN}`, `berry-demo--other--acme-company.${DOMAIN}`, `berry-demo--ultra--acme-company--x.${DOMAIN}`, `a.${bh('berry-demo')}`, `random.${DOMAIN}`, `berry-demo--ultra.example.test`, `ab--ultra.${DOMAIN}`, bh('www'), bh('admin')]) {
      const res = await request(preview.port, '/questions', { host: name });
      assert.equal(res.status, 404, name);
      assert.equal(res.text, 'Unknown host\n', name);
      assert.equal(res.headers['x-foliwake-site'], undefined, name);
      assert.equal(res.headers['cache-control'], 'no-store, private', name);
    }
    for (const name of [bh('nobody-owns-this'), bh('zz-00000000')]) {
      const res = await request(preview.port, '/questions', { host: name });
      assert.equal(res.status, 404, name);
      assert.match(res.text, /Unknown branch preview/, name);
      assert.equal(res.headers['x-preview-branch'], undefined);
      assert.doesNotMatch(res.text, /Draft one/);
    }
  });

  test('organisation in the host (2026-11-09): <branch>--<site>--<org> serves the branch, the two-part form stays an alias', async () => {
    for (const name of [`berry-demo--ultra--acme-company.${DOMAIN}`, bh('berry-demo'), `${siteFallbackName(branchLabel('berry-demo'))}--ultra--acme-company.${DOMAIN}`]) {
      const res = await request(preview.port, '/questions', { host: name });
      assert.equal(res.status, 200, name);
      assert.equal(res.headers['x-preview-branch'], 'berry-demo', name);
    }
    // Names too long for `--ultra--acme-company` keep their exact two-part hosts. A collision:
    // two names with the same 8 hex each get their own URL, and each URL serves its own branch.
    const pair = [`${'x'.repeat(30)}20969`, `${'x'.repeat(30)}22322`];
    assert.equal(branchLabel(pair[0]).slice(-8), branchLabel(pair[1]).slice(-8));
    for (const [i, branch] of pair.entries()) {
      assert.equal((await managers.ultra.select({ branch, codeRelease: [cd.hero, cd.hero2][i], sourceRevision: REV(7), sequence: 150 + i })).state, 'done');
    }
    for (const [i, branch] of pair.entries()) {
      const name = `${siteBranchHostLabel('ultra', branchLabel(branch), null, 'acme-company')}.${DOMAIN}`;
      assert.equal(name, `${siteFallbackName(branchLabel(branch))}--ultra.${DOMAIN}`, 'the exact two-part host');
      const res = await request(preview.port, '/questions', { host: name });
      assert.equal(res.status, 200, name);
      assert.equal(res.headers['x-preview-branch'], branch, name);
      assert.equal(res.headers['x-code-release'], [cd.hero, cd.hero2][i], name);
    }
  });

  test('cross-site: a host naming another site resolves only in that site\'s store', async () => {
    // ultra's branch on site `other`, with other's own token: other has no such branch.
    for (const name of [bh('berry-demo', 'other'), bh(siteFallbackName(branchLabel('berry-demo')), 'other')]) {
      const res = await request(preview.port, '/questions', { host: name, headers: auth(TOKEN.other) });
      assert.equal(res.status, 404, name);
      assert.match(res.text, /Unknown branch preview/);
      assert.equal(res.headers['x-foliwake-site'], 'other');
    }
    // ultra's code is not reachable through other's hosts.
    const code = await request(preview.port, `/code/${cd.berry2}/styles/styles.css`, { host: `preview-other.${DOMAIN}`, headers: auth(TOKEN.other) });
    assert.equal(code.status, 404);
    // `other` serves its own branch on its own host.
    const otherCd = (await readJson(stores.other, `site-releases/${(await readJson(stores.other, 'refs/live.json')).site_release}.json`)).code_release;
    assert.equal((await managers.other.select({ branch: 'berry-demo', codeRelease: otherCd, sourceRevision: REV(9), sequence: 1 })).state, 'done');
    const own = await request(preview.port, '/questions', { host: bh('berry-demo', 'other'), headers: auth(TOKEN.other) });
    assert.equal(own.status, 200);
    assert.equal(own.headers['x-code-release'], otherCd);
    assert.equal(own.headers['x-foliwake-site'], 'other');
    assert.equal((await request(preview.port, '/questions', { host: bh('berry-demo') })).headers['x-code-release'], cd.berry2, 'ultra unchanged');
  });

  test('collisions: the first claimant owns the readable name; the others are served on their hash-suffixed fallback', async () => {
    const first = await managers.ultra.select({ branch: 'feature/hero', codeRelease: cd.hero, sourceRevision: REV(4), sequence: 200 });
    assert.equal(first.host, 'feature-hero');
    const second = await managers.ultra.select({ branch: 'feature-hero', codeRelease: cd.hero2, sourceRevision: REV(5), sequence: 201 });
    assert.equal(second.host, null);
    assert.match(second.hostNote, /belongs to branch "feature\/hero"/);
    const readable = await request(preview.port, '/questions', { host: bh('feature-hero') });
    assert.equal(readable.headers['x-preview-branch'], 'feature/hero');
    assert.equal(readable.headers['x-code-release'], cd.hero);
    for (const [branch, code] of [['feature/hero', cd.hero], ['feature-hero', cd.hero2]]) {
      const res = await request(preview.port, '/questions', { host: bh(siteFallbackName(branchLabel(branch))) });
      assert.equal(res.status, 200, branch);
      assert.equal(res.headers['x-preview-branch'], branch);
      assert.equal(res.headers['x-code-release'], code);
    }
    // A branch whose slug looks like a fallback (`-<8 hex>`) is served on its own fallback only.
    assert.equal((await managers.ultra.select({ branch: 'fix-deadbeef', codeRelease: cd.fix, sourceRevision: REV(6), sequence: 202 })).state, 'done');
    assert.equal((await request(preview.port, '/questions', { host: bh('fix-deadbeef') })).status, 404);
    const fixHost = await request(preview.port, '/questions', { host: bh(siteFallbackName(branchLabel('fix-deadbeef'))) });
    assert.equal(fixHost.headers['x-code-release'], cd.fix);
  });

  test('ordered deletion and revival: an out-of-order delete cannot retire the revived preview', async () => {
    const label = branchLabel('feature/green');
    const removed = await managers.ultra.remove({ branch: 'feature/green', sequence: 300 });
    assert.equal(removed.state, 'done', JSON.stringify(removed));
    for (const name of [bh('feature-green'), bh(siteFallbackName(label))]) {
      assert.equal((await request(preview.port, '/questions', { host: name })).status, 404, name);
      assert.equal((await request(preview.port, `/code/${cd.green}/styles/styles.css`, { host: name })).status, 404, `${name} asset`);
    }
    assert.equal((await stores.ultra.get(`code-releases/${cd.green}.json`)).status, 'ok', 'immutable release retained');
    // A delayed update from before the deletion does not revive it.
    assert.equal((await managers.ultra.select({ branch: 'feature/green', codeRelease: cd.green, sourceRevision: REV(7), sequence: 299 })).code, 'BRANCH_SUPERSEDED');
    assert.equal((await request(preview.port, '/questions', { host: bh('feature-green') })).status, 404);
    // Pushed again: revived, readable name re-claimed.
    const revived = await managers.ultra.select({ branch: 'feature/green', codeRelease: cd.green, sourceRevision: REV(8), sequence: 302 });
    assert.equal(revived.state, 'done');
    assert.equal(revived.host, 'feature-green');
    // The delete event of an older run completes late: refused, preview stays.
    const late = await managers.ultra.remove({ branch: 'feature/green', sequence: 301 });
    assert.equal(late.code, 'BRANCH_SUPERSEDED');
    const res = await request(preview.port, '/questions', { host: bh('feature-green') });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-code-release'], cd.green);
  });

  test('out-of-order update completion: the newest revision stays', async () => {
    assert.equal((await managers.ultra.select({ branch: 'berry-demo', codeRelease: cd.berry, sourceRevision: REV(1), sequence: 101 })).code, 'BRANCH_SUPERSEDED');
    assert.equal((await request(preview.port, '/questions', { host: bh('berry-demo') })).headers['x-code-release'], cd.berry2);
  });
});

// Preview & publish (unit/API tests): the public base addresses `previewUrl` /
// `liveUrl` (on save and when links are built), joining a base with page paths,
// derived links only in confirmed local mode (never an internal port on a
// public host), no credential in any link or API field, every publication
// status incl. a moved page and a live page absent from the preview (§2.1),
// the problem from the last attempt (§2.2), blocked reasons with evidence (§5)
// and the author-facing preview steps reported by the operation (§3).
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { validateCandidate } from '../../dist/admin/config-file.js';
import { Operations, previewRequest } from '../../dist/admin/operations.js';
import { codePrepareThroughCore, releaseCodeThroughCore } from '../helpers/core-sync.js';
import { runCommand } from '../../dist/cli/commands.js';
import { PublishError } from '../../dist/publish/errors.js';
import { ConfigError, parseProjectConfig } from '../../dist/sites/config.js';
import { foldersOf, inFolder, normalizeFolder } from '../../dist/sites/folders.js';
import { baseUrlProblem, joinPageUrl, siteLinks } from '../../dist/sites/urls.js';
import { SourceError } from '../../dist/sources/config.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { installAdminPlugins, signIn, startAdmin } from './helpers.js';
import { writeFixturePages } from '../sources/helpers.js';
import { createS3Store } from '../../dist/store/index.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;

describe('§4.2 base addresses: validation', () => {
  test('accepted: http(s) origins, with or without port and trailing slash', () => {
    for (const ok of ['https://preview.example.com', 'https://preview.example.com/', 'http://preview.gadget-demo.localhost:18181', 'HTTPS://Example.COM', 'http://127.0.0.1:8081/', 'https://[::1]:8443']) {
      assert.equal(baseUrlProblem(ok, 'previewUrl'), null, ok);
    }
  });

  test('refused: other schemes, credentials, query, fragment, path prefix, whitespace, relative', () => {
    const cases = {
      'ftp://example.com': /only http and https/,
      'javascript:alert(1)': /only http and https/,
      'file:///etc/passwd': /only http and https/,
      'https://user@example.com': /credentials/,
      'https://user:pass@example.com/': /credentials/,
      'https://@example.com': /credentials/,
      'https://example.com?': /query/,
      'https://example.com/?a=1': /query/,
      'https://example.com#': /fragment/,
      'https://example.com/#top': /fragment/,
      'https://example.com/lessons': /path prefix/,
      'https://example.com/lessons/': /path prefix/,
      'https://example.com//': /path prefix/,
      'https://example.com\\x': /path prefix/,
      ' https://example.com': /must be/,
      'https://exa mple.com': /must be/,
      'example.com': /only http and https/,
      '/relative': /only http and https/,
      '': /must be/,
    };
    for (const [value, expected] of Object.entries(cases)) {
      const problem = baseUrlProblem(value, 'previewUrl');
      assert.ok(problem, `refused: ${JSON.stringify(value)}`);
      assert.match(problem, /^"previewUrl" must be/);
      assert.match(problem, expected, `${JSON.stringify(value)}: ${problem}`);
    }
    for (const value of [42, null, {}, ['https://example.com']]) assert.ok(baseUrlProblem(value, 'liveUrl'), String(value));
  });

  test('the configuration loader refuses a bad address by field and resolves a good one (on save: validateCandidate)', async () => {
    const site = {
      id: 'a',
      code: { root: './code' },
      sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
      storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-url-a' },
      stateDir: './state',
      liveHosts: ['a.example.com'],
      previewBaseHost: 'preview.a.example.com',
    };
    const file = path.join(os.tmpdir(), 'foliwake-url-test', 'foliwake.config.json');
    const bad = { version: 1, sites: [{ ...site, previewUrl: 'https://u:p@preview.a.example.com', liveUrl: 'https://a.example.com/?x' }] };
    await assert.rejects(parseProjectConfig({ raw: bad, file, env: {} }), (error) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.problems.some((p) => /"previewUrl" must be .*credentials/.test(p)), error.problems.join('\n'));
      assert.ok(error.problems.some((p) => /"liveUrl" must be .*query/.test(p)), error.problems.join('\n'));
      return true;
    });
    const v = await validateCandidate({ raw: bad, file, env: {}, siteIndex: 0, siteId: 'a' });
    assert.equal(v.valid, false);
    assert.match(v.fields.previewUrl, /credentials/);
    assert.match(v.fields.liveUrl, /query/);
    const good = await parseProjectConfig({ raw: { version: 1, sites: [{ ...site, previewUrl: 'https://preview.a.example.com/', liveUrl: 'https://a.example.com' }] }, file, env: {} });
    assert.equal(good.sites.get('a').previewUrl, 'https://preview.a.example.com/');
    assert.equal(good.sites.get('a').liveUrl, 'https://a.example.com');
    const none = await parseProjectConfig({ raw: { version: 1, sites: [site] }, file, env: {} });
    assert.equal(none.sites.get('a').previewUrl, null);
  });
});

describe('§4.2 joining a base address with page paths', () => {
  test('per-segment encoding, no double slashes, root and trailing slash, no dot segments', () => {
    const base = 'https://preview.example.com/';
    assert.equal(joinPageUrl(base, '/'), 'https://preview.example.com/');
    assert.equal(joinPageUrl('https://preview.example.com', '/lessons/beacons'), 'https://preview.example.com/lessons/beacons');
    assert.equal(joinPageUrl(base, '/lessons/beacons'), 'https://preview.example.com/lessons/beacons', 'no double slash after a trailing-slash base');
    assert.equal(joinPageUrl(base, '//lessons///beacons'), 'https://preview.example.com/lessons/beacons');
    assert.equal(joinPageUrl(base, '/lessons/'), 'https://preview.example.com/lessons/');
    assert.equal(joinPageUrl(base, '/a b/ünï/c?d#e'), 'https://preview.example.com/a%20b/%C3%BCn%C3%AF/c%3Fd%23e');
    assert.equal(joinPageUrl(base, '/a%20b'), 'https://preview.example.com/a%20b', 'an already encoded segment is not encoded twice');
    assert.equal(joinPageUrl('http://preview.x.localhost:18181', '/help'), 'http://preview.x.localhost:18181/help');
    for (const bad of ['/../etc', '/a/../b', '/./a', '/a/%2e%2e/b', '/a%2Fb', 'relative', '', null]) assert.equal(joinPageUrl(base, bad), null, String(bad));
    // The base is validated again when a link is built.
    for (const badBase of ['https://u:p@example.com', 'https://example.com/prefix', 'ftp://example.com', 'https://example.com/?q']) assert.equal(joinPageUrl(badBase, '/help'), null, badBase);
  });
});

describe('§1.1 folders are URL segments (the Folder filter)', () => {
  test('prefix boundary: /lessons holds /lessons, /lessons/ and /lessons/…, never /lessons-old; the root holds everything; a trailing slash on the folder is the same folder', () => {
    for (const folder of ['/lessons', '/lessons/', '/lessons//']) {
      assert.equal(normalizeFolder(folder), '/lessons');
      assert.equal(inFolder('/lessons', folder), true);
      assert.equal(inFolder('/lessons/', folder), true);
      assert.equal(inFolder('/lessons/beacons', folder), true);
      assert.equal(inFolder('/lessons/a/b', folder), true);
      assert.equal(inFolder('/lessons-old', folder), false);
      assert.equal(inFolder('/lessons-old/x', folder), false);
      assert.equal(inFolder('/lessonsx', folder), false);
      assert.equal(inFolder('/', folder), false);
      assert.equal(inFolder('/other/lessons', folder), false);
    }
    for (const pagePath of ['/', '/help', '/lessons/beacons']) assert.equal(inFolder(pagePath, '/'), true, pagePath);
    assert.equal(normalizeFolder('/'), '/');
    assert.equal(normalizeFolder('lessons'), null);
    assert.equal(inFolder('/lessons', 'lessons'), false);
    assert.equal(inFolder('/lessons/a', '/lessons/a'), true);
    assert.equal(inFolder('/lessons/ab', '/lessons/a'), false);
  });

  test('folders are the ancestors of the page paths, sorted; a page is not its own folder', () => {
    assert.deepEqual(foldersOf(['/', '/help', '/lessons', '/lessons/beacons', '/lessons/signals/old', '/lessons-old/x', '/a/']), ['/lessons', '/lessons-old', '/lessons/signals']);
  });
});

describe('§4.1 where links come from', () => {
  const local = { previewBaseHost: 'preview.gadget-demo.localhost', liveHosts: ['gadget-demo.localhost'], previewPort: 18181, originPort: 18180 };

  test('confirmed local mode: a localhost host with the listener port; "local, no password" or "local, preview password configured"', () => {
    const links = siteLinks(local);
    assert.deepEqual(links.preview, { base: 'http://preview.gadget-demo.localhost:18181', origin: 'derived', missing: null });
    assert.deepEqual(links.live, { base: 'http://gadget-demo.localhost:18180', origin: 'derived', missing: null });
    assert.equal(links.mode, 'local-no-password');
    assert.equal(siteLinks({ ...local, previewTokenEnv: 'GADGET_PREVIEW_TOKEN' }).mode, 'local-password-configured');
  });

  test('never the internal port on a public host: no link, and what to configure', () => {
    const links = siteLinks({ previewBaseHost: 'preview.example.com', liveHosts: ['www.example.com'], previewPort: 8081, originPort: 8080 });
    assert.equal(links.preview.base, null);
    assert.equal(links.live.base, null);
    assert.equal(links.mode, 'none');
    assert.equal(links.preview.missing, 'Set the public preview address in Addresses & access.');
    assert.equal(links.live.missing, 'Set the public live address in Addresses & access.');
    // A host that merely contains "localhost" is not a localhost name.
    assert.equal(siteLinks({ ...local, previewBaseHost: 'localhost.example.com' }).preview.base, null);
    assert.equal(siteLinks({ ...local, previewBaseHost: 'mylocalhost' }).preview.base, null);
  });

  test('explicit public addresses win (no port appended); "public, protection not verified"; an invalid one gives no link', () => {
    const links = siteLinks({ ...local, previewUrl: 'https://preview.example.com/', liveUrl: 'https://www.example.com', previewTokenEnv: 'T' });
    assert.deepEqual(links.preview, { base: 'https://preview.example.com', origin: 'explicit', missing: null });
    assert.deepEqual(links.live, { base: 'https://www.example.com', origin: 'explicit', missing: null });
    assert.equal(links.mode, 'public-not-verified');
    const bad = siteLinks({ ...local, previewUrl: 'https://u:p@preview.example.com' });
    assert.equal(bad.preview.base, null);
    assert.match(bad.preview.missing, /credentials.*Fix it in Addresses & access\./);
    assert.equal(bad.mode, 'none');
  });
});

test('§3 "Update preview" asks for every page (scope "site"); without it a single synced source previews only its pages (Sync & preview)', () => {
  assert.deepEqual(previewRequest({ pages: null, syncFirst: ['docs'], scope: 'site' }), { pages: null, syncFirst: ['docs'], scope: 'site', syncPages: false });
  assert.deepEqual(previewRequest({ pages: null, syncFirst: ['docs'] }), { pages: null, syncFirst: ['docs'], scope: 'auto', syncPages: false });
  // «Preview this page»: the syncs read only these pages' items.
  assert.deepEqual(previewRequest({ pages: ['a'], syncFirst: ['docs'], syncPages: true }), { pages: ['a'], syncFirst: ['docs'], scope: 'auto', syncPages: true });
  assert.throws(() => previewRequest({ pages: null, syncFirst: ['docs'], syncPages: true }), /`syncPages` must be true, with a list of `pages`/);
  assert.throws(() => previewRequest({ pages: null, scope: 'source' }), /`scope` must be "site"/);
});

describe('§3 preview steps come only from reported events', () => {
  const SITE = {
    id: 's',
    codeRoot: path.join(os.homedir(), 'sites', 'demo'),
    stateDir: path.join(os.homedir(), 'sites', 'demo', '.foliwake'),
    contentRoot: path.join(os.homedir(), 'sites', 'demo', 'content'),
    store: { bucket: 'demo-bucket', endpoint: 'http://127.0.0.1:9' },
    cache: {},
    sources: [],
  };
  const committed = { result: { operationId: 'op', kind: 'preview', state: 'committed', generation: 2, siteRelease: `sr_${'b'.repeat(32)}` }, inputs: {}, warnings: [] };
  const ended = (job) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = () => (job.state !== 'running' ? resolve(job) : Date.now() - started > 5000 ? reject(new Error(JSON.stringify(job))) : setImmediate(poll));
      poll();
    });

  test('checking → preparing → ready, each entered when the operation reports it', async () => {
    const gates = [];
    const gate = () => new Promise((resolve) => gates.push(resolve));
    const seen = [];
    let job;
    const ops = new Operations({
      env: {},
      currentConfigDigest: async () => null,
      contentOperation: async (_site, { onProgress }) => {
        seen.push(JSON.stringify(job.progress)); // before the engine reports anything: reading the content
        await gate();
        onProgress({ stage: 'validating' });
        seen.push(JSON.stringify(job.progress));
        await gate();
        onProgress({ stage: 'preparing-images' });
        onProgress({ stage: 'uploading' });
        seen.push(JSON.stringify(job.progress));
        onProgress({ stage: 'committing' });
        onProgress({ stage: 'committed' });
        return committed;
      },
    });
    job = ops.startPreview(SITE, { pages: null, syncFirst: [], registry: null });
    assert.deepEqual(job.progress, [], 'nothing is shown before the operation starts');
    while (gates.length === 0) await new Promise((r) => setImmediate(r));
    gates.shift()();
    while (gates.length === 0) await new Promise((r) => setImmediate(r));
    gates.shift()();
    await ended(job);
    assert.deepEqual(seen.map((s) => JSON.parse(s)), [
      [{ id: 'checking', state: 'running' }],
      [{ id: 'checking', state: 'running' }],
      [{ id: 'checking', state: 'done' }, { id: 'preparing', state: 'running' }],
    ]);
    assert.equal(job.state, 'succeeded');
    assert.deepEqual(job.progress, [{ id: 'checking', state: 'done' }, { id: 'preparing', state: 'done' }, { id: 'ready', state: 'done' }]);
  });

  test('a failure marks the step it happened in; no later step is shown', async () => {
    const atPreparing = new Operations({
      env: {},
      currentConfigDigest: async () => null,
      contentOperation: async (_site, { onProgress }) => {
        onProgress({ stage: 'validating' });
        onProgress({ stage: 'preparing-images' });
        throw new PublishError('PUBLISH_PATH_TAKEN', 'Path /help is owned by live page "old-help".');
      },
    });
    const one = await ended(atPreparing.startPreview(SITE, { pages: null, syncFirst: [], registry: null }));
    assert.equal(one.state, 'failed');
    assert.deepEqual(one.progress, [{ id: 'checking', state: 'done' }, { id: 'preparing', state: 'failed' }]);

    const atReading = new Operations({
      env: {},
      currentConfigDigest: async () => null,
      contentOperation: async () => {
        throw new SourceError('SOURCE_UNAVAILABLE', 'The content folder cannot be read.');
      },
    });
    const two = await ended(atReading.startPreview(SITE, { pages: null, syncFirst: [], registry: null }));
    assert.equal(two.state, 'failed');
    assert.deepEqual(two.progress, [{ id: 'checking', state: 'failed' }]);

    // A publication has no preview steps.
    const publish = new Operations({ env: {}, currentConfigDigest: async () => null, contentOperation: async () => ({ ...committed, result: { ...committed.result, kind: 'content_publish' } }) });
    const three = await ended(publish.startPublish(SITE, { pages: ['p'], expect: { preview: `sr_${'a'.repeat(32)}` } }));
    assert.deepEqual(three.progress, []);
  });
});

describe('release view: statuses, links, last attempt and blocked reasons from a real admin (SeaweedFS)', { skip }, () => {
  const TOKEN = 'ux-preview-token-value-7731';
  const PURGE = 'ux-purge-token-value-1209';
  let p;
  let admin;
  let client;
  let content;

  const write = (name, id, pagePath, title, body) => writeFile(path.join(content, name), `---\nid: ${id}\npath: ${pagePath}\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`);
  async function waitJob(id) {
    for (const deadline = Date.now() + 60_000; ; ) {
      const got = await client.get(`/api/sites/a/operations/${id}`);
      assert.equal(got.status, 200, got.text);
      if (got.json.state !== 'running') return got.json;
      if (Date.now() > deadline) throw new Error(`job ${id} still running`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  async function run(route, body) {
    const started = await client.post(`/api/sites/a${route}`, body);
    assert.equal(started.status, 202, started.text);
    return waitJob(started.json.job.id);
  }
  const release = async () => {
    const got = await client.get('/api/sites/a/release');
    assert.equal(got.status, 200, got.text);
    assert.ok(!got.text.includes(TOKEN) && !got.text.includes(PURGE) && !got.text.includes(admin.token), 'no credential value in the release view');
    return got.json;
  };
  const byId = (view) => Object.fromEntries(view.pages.map((page) => [page.pageId, page]));
  let printed = [];
  async function cli(name, args, extra = {}) {
    const log = console.log;
    const error = console.error;
    const settle = process.env.FOLIWAKE_SETTLE_DELAY_MS;
    printed = [];
    console.log = (...v) => printed.push(v.join(' '));
    console.error = () => {};
    process.env.FOLIWAKE_SETTLE_DELAY_MS = '20';
    try {
      return await runCommand({ name, args, options: { config: p.file, site: 'a', ...extra } });
    } finally {
      if (settle === undefined) delete process.env.FOLIWAKE_SETTLE_DELAY_MS;
      else process.env.FOLIWAKE_SETTLE_DELAY_MS = settle;
      console.log = log;
      console.error = error;
    }
  }

  before(async () => {
    p = await makeProject({ ids: ['a'] });
    assert.match(p.site('a').store.bucket, /^foliwake-test-a-/);
    const config = JSON.parse(await readFile(p.file, 'utf8'));
    const [site] = config.sites;
    const contentRoot = site.sources[0].settings.root;
    content = path.join(p.root, contentRoot);
    config.listeners = { livePort: 28380, previewPort: 28381 };
    config.sites = [{ ...site, previewTokenEnv: 'UX_PREVIEW_TOKEN', sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: contentRoot } }] }];
    await writeFile(p.file, `${JSON.stringify(config, null, 2)}\n`);
    await write('about.md', 'about', '/about', 'About us', 'About.');
    assert.equal((await codePrepareThroughCore({ configFile: p.file, site: 'a' })).code, 0);
    admin = await startAdmin(p.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: '20', UX_PREVIEW_TOKEN: TOKEN, UX_PURGE_TOKEN: PURGE } });
    client = await signIn(admin);
  });

  after(async () => {
    await admin?.stop();
    if (p) {
      await deleteTestBucket(p.site('a').store).catch(() => {});
      await p.cleanup();
    }
  });

  test('no preview yet: NO_PREVIEW is a blocked reason; the link mode is derived from the configuration', async () => {
    const view = await release();
    assert.equal(view.preview, null);
    assert.deepEqual(view.blocked.map((b) => b.code), ['NO_PREVIEW']);
    assert.equal(view.links.mode, 'local-password-configured', 'previewTokenEnv is named in the configuration');
    assert.equal(view.links.previewPasswordConfigured, true);
    assert.equal(view.links.preview.base, 'http://preview.a.localhost:28381');
    assert.equal(view.links.live.base, 'http://a.localhost:28380');
  });

  test('every status (new, same, changed, moved, published · not in the current preview), titles, links and the problem from the last attempt', async () => {
    const first = await run('/preview', { pages: null });
    assert.equal(first.state, 'succeeded', first.message);
    assert.deepEqual(first.progress.map((s) => s.id), ['checking', 'preparing', 'ready']);
    let view = await release();
    const ids = Object.keys(byId(view)).sort();
    assert.deepEqual(ids, ['about', 'help', 'home', 'questions']);
    assert.ok(view.pages.every((page) => page.state === 'new' && page.selectable && page.links.live === null), JSON.stringify(view.pages));
    assert.equal(byId(view).about.title, 'About us');
    assert.equal(byId(view).help.links.preview, 'http://preview.a.localhost:28381/help');
    assert.equal(byId(view).home.links.preview, 'http://preview.a.localhost:28381/');
    assert.equal(view.lastAttempt.outcome, 'succeeded');
    assert.equal(view.lastAttempt.release, view.preview.release);
    assert.deepEqual(view.blocked, [], 'nothing blocks a publication of this preview');

    const published = await run('/publish', { pages: ['about', 'help', 'home', 'questions'], expect: view.expect });
    assert.equal(published.state, 'succeeded', published.message);

    // Edits: help moves, questions changes, home gets a content error (published, left out of the next
    // preview), a never-published page has an error, a new page appears; about stays the same.
    const broken = (id, pagePath) => `---\nid: ${id}\npath: ${pagePath}\ntitle: ${id}\n---\n\n\`\`\`component\nname: no-such-component\n\`\`\`\n`;
    await write('help.md', 'help', '/support', 'Help', 'Help moved.');
    await write('questions.md', 'questions', '/questions', 'Questions', 'Questions changed.');
    await writeFile(path.join(content, 'index.md'), broken('home', '/'));
    await writeFile(path.join(content, 'broken.md'), broken('broken', '/broken'));
    await write('fresh.md', 'fresh', '/fresh', 'Fresh page', 'New.');
    const second = await run('/preview', { pages: null });
    assert.equal(second.state, 'succeeded', second.message);
    // A page published after this preview (CLI, local-folder-only site): live, not in the current preview.
    await write('extra.md', 'extra', '/extra', 'Extra', 'Extra.');
    assert.equal(await cli('publish', ['extra'], { json: true, wait: true }), 0);

    view = await release();
    const pages = byId(view);
    assert.equal(pages.fresh.state, 'new');
    assert.equal(pages.fresh.title, 'Fresh page');
    assert.equal(pages.fresh.links.live, null);
    assert.equal(pages.home.state, 'same', 'still published; the preview shows its live version');
    assert.equal(pages.home.problem, 'This page was omitted from the latest preview update.', 'the problem is shown next to the status, not instead of it');
    assert.equal(pages.about.problem, null);
    assert.equal(pages.about.state, 'same');
    assert.equal(pages.about.selectable, false);
    assert.equal(pages.questions.state, 'changed');
    assert.equal(pages.help.state, 'moved');
    assert.equal(pages.help.livePath, '/help');
    assert.equal(pages.help.previewPath, '/support');
    assert.equal(pages.help.links.preview, 'http://preview.a.localhost:28381/support', 'Open preview: the new path');
    assert.equal(pages.help.links.live, 'http://a.localhost:28380/help', 'Open live: the old published path');
    assert.equal(pages.extra.state, 'live-only');
    assert.equal(pages.extra.selectable, false);
    assert.equal(pages.extra.links.preview, null);
    assert.equal(pages.extra.links.live, 'http://a.localhost:28380/extra');
    assert.deepEqual(view.leftOut, ['broken'], 'a never-published page with errors is reported, not listed');
    // Why each page was left out, by file and title, with its problems (not page IDs alone).
    assert.deepEqual(view.omitted.map((page) => [page.pageId, page.file, page.title]).sort(), [['broken', 'broken.md', 'broken'], ['home', 'index.md', 'home']]);
    for (const page of view.omitted) {
      assert.ok(page.problems.length > 0, JSON.stringify(page));
      assert.ok(page.problems.every((problem) => problem.severity === 'error' && problem.file === page.file && problem.code && problem.message), JSON.stringify(page.problems));
    }
    assert.ok(view.preview.liveChangedSince, 'live committed after this preview (the CLI publication)');
    for (const page of view.pages) for (const link of Object.values(page.links)) if (link) assert.doesNotMatch(link, /@|token|:28380\/\/|[?#]/, link);
  });

  test('saved public addresses: validated on save (field errors, file unchanged), then links use them without any port; mode "public, protection not verified"', async () => {
    const before = await readFile(p.file);
    const revision = (await client.get('/api/project')).json.revision;
    const current = (await client.get('/api/sites/a')).json.raw;
    const refused = await client.put('/api/sites/a', { revision, site: { ...current, previewUrl: `https://preview:${TOKEN}@preview.a.example.com`, liveUrl: 'https://a.example.com/lessons' } });
    assert.equal(refused.status, 422, refused.text);
    assert.equal(refused.json.error.code, 'CONFIG_INVALID');
    assert.match(refused.json.error.fields.previewUrl, /credentials/);
    assert.match(refused.json.error.fields.liveUrl, /path prefix/);
    assert.deepEqual(await readFile(p.file), before, 'nothing written');

    const saved = await client.put('/api/sites/a', { revision, site: { ...current, previewUrl: 'https://preview.a.example.com/', liveUrl: 'https://a.example.com' } });
    assert.equal(saved.status, 200, saved.text);
    const written = JSON.parse(await readFile(p.file, 'utf8'));
    assert.equal(written.sites[0].previewUrl, 'https://preview.a.example.com/');
    assert.equal(written.sites[0].liveUrl, 'https://a.example.com');
    assert.equal((await readFile(p.file, 'utf8')).endsWith('}\n'), true, 'the writer’s format');

    const view = await release();
    assert.equal(view.links.mode, 'public-not-verified');
    const pages = byId(view);
    assert.equal(pages.help.links.preview, 'https://preview.a.example.com/support');
    assert.equal(pages.help.links.live, 'https://a.example.com/help');
    for (const page of view.pages) for (const link of Object.values(page.links)) if (link) assert.doesNotMatch(link, /:2838[01]/, 'no internal port on a public host');

    // Removing them again: back to the derived local links.
    const again = await client.put('/api/sites/a', { revision: saved.json.revision, site: current });
    assert.equal(again.status, 200, again.text);
    assert.equal((await release()).links.mode, 'local-password-configured');
  });

  test('blocked reasons carry their evidence: code changed since the preview', async () => {
    const view = await release();
    assert.deepEqual(view.blocked, []);
    // Promote new code: live now runs other code than the preview was rendered with.
    const { execFileSync } = await import('node:child_process');
    const code = path.join(p.root, 'a-frontend');
    await writeFile(path.join(code, 'styles', 'styles.css'), `${await readFile(path.join(code, 'styles', 'styles.css'), 'utf8')}\n/* ux change */\n`);
    execFileSync('git', ['-C', code, 'commit', '-qam', 'ux change'], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
    const { prepared, released } = await releaseCodeThroughCore({ configFile: p.file, site: 'a' });
    assert.match(prepared.result.codeRelease, /^cd_/);
    assert.equal(released.state, 'succeeded', JSON.stringify(released));
    const after = await release();
    const blocked = after.blocked.find((b) => b.code === 'CODE_CHANGED');
    assert.ok(blocked, JSON.stringify(after.blocked));
    assert.equal(blocked.evidence.preview, after.preview.code);
    assert.equal(blocked.evidence.live, after.live.code);
    assert.notEqual(blocked.evidence.preview, blocked.evidence.live);
  });
});

// Follow-up 1, item 3: "Update preview" (`scope: "site"`) on a mixed site — a local Markdown folder and a
// snapshot source. The preview holds every page at its current content; live is unchanged; a failing
// sync keeps the previous preview byte for byte.
describe('scope "site" on a mixed site (local folder + snapshot source): exact pages and content of the preview (SeaweedFS)', { skip }, () => {
  const SECRET = 'ux-mixed-docs-token-4410';
  let p;
  let admin;
  let client;
  let store;
  let content;
  const docs = (revision, body, extra = {}) => writeFixturePages(path.join(p.root, 'm-docs'), { revision, token: SECRET, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body, ...extra }] });
  const bytes = async (key) => {
    const got = await store.get(key);
    return got.status === 'ok' ? got.body : null;
  };
  // The current preview as stored: page path → rendered body.
  async function previewBodies() {
    const ref = JSON.parse(await bytes('refs/preview.json'));
    const sr = JSON.parse(await bytes(`preview/site-releases/${ref.site_release}.json`));
    const cr = JSON.parse(await bytes(`preview/content-releases/${sr.content_release}.json`));
    const out = {};
    for (const [pagePath, entry] of Object.entries(cr.entries)) out[pagePath] = (await bytes(`preview/blobs/sha256/${entry.body.replace('sha256:', '')}`)).toString('utf8');
    return { release: ref.site_release, bodies: out };
  }
  async function run(body) {
    const started = await client.post('/api/sites/m/preview', body);
    assert.equal(started.status, 202, started.text);
    for (const deadline = Date.now() + 60_000; ; ) {
      const got = await client.get(`/api/sites/m/operations/${started.json.job.id}`);
      if (got.json.state !== 'running') return got.json;
      if (Date.now() > deadline) throw new Error('job still running');
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  before(async () => {
    p = await makeProject({ ids: ['m'] });
    assert.match(p.site('m').store.bucket, /^foliwake-test-m-/);
    store = createS3Store(p.site('m').store);
    const registry = await installAdminPlugins(p.root);
    await docs('r1', 'Docs version one.');
    const config = JSON.parse(await readFile(p.file, 'utf8'));
    const [site] = config.sites;
    const contentRoot = site.sources[0].settings.root;
    content = path.join(p.root, contentRoot);
    config.sites = [{ ...site, sources: [
      { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: contentRoot } },
      { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './m-docs/pages.json' }, credentials: { token: 'UX_MIXED_TOKEN' } },
    ] }];
    await writeFile(p.file, `${JSON.stringify(config, null, 2)}\n`);
    const saved = { plugins: process.env.FOLIWAKE_PLUGINS, token: process.env.UX_MIXED_TOKEN };
    process.env.FOLIWAKE_PLUGINS = registry;
    process.env.UX_MIXED_TOKEN = SECRET;
    const log = console.log;
    console.log = () => {};
    try {
      assert.equal(await codePrepareThroughCore({ configFile: p.file, site: 'm' }).then((r) => r.code), 0);
    } finally {
      console.log = log;
      if (saved.plugins === undefined) delete process.env.FOLIWAKE_PLUGINS;
      else process.env.FOLIWAKE_PLUGINS = saved.plugins;
      if (saved.token === undefined) delete process.env.UX_MIXED_TOKEN;
      else process.env.UX_MIXED_TOKEN = saved.token;
    }
    admin = await startAdmin(p.file, { env: { FOLIWAKE_PLUGINS: registry, UX_MIXED_TOKEN: SECRET, FOLIWAKE_SETTLE_DELAY_MS: '20' } });
    client = await signIn(admin);
  });

  after(async () => {
    await admin?.stop();
    if (p) {
      await deleteTestBucket(p.site('m').store).catch(() => {});
      await p.cleanup();
    }
  });

  test('Update preview syncs first and previews every page with its current content; live is unchanged; a failing sync keeps the previous preview', async () => {
    const liveBefore = await bytes('refs/live.json');
    const first = await run({ pages: null, syncFirst: ['docs'], scope: 'site' });
    assert.equal(first.state, 'succeeded', first.message);
    assert.deepEqual(first.steps.map((s) => [s.kind, s.source ?? null, s.state]), [['sync', 'docs', 'succeeded'], ['preview', null, 'succeeded']]);
    assert.deepEqual(first.progress.map((s) => `${s.id}:${s.state}`), ['fetching:done', 'checking:done', 'preparing:done', 'ready:done']);
    let stored = await previewBodies();
    assert.deepEqual(Object.keys(stored.bodies).sort(), ['/', '/docs/a', '/help', '/questions'], 'every page of both sources, nothing else');
    assert.match(stored.bodies['/docs/a'], /Docs version one\./);
    assert.match(stored.bodies['/help'], /Help for site M\./);
    let view = (await client.get('/api/sites/m/release')).json;
    assert.equal(view.preview.release, stored.release);
    assert.deepEqual([...view.preview.previewed].sort(), view.pages.map((page) => page.pageId).sort(), 'the preview prepared every page (not only the synced source)');
    assert.equal(view.preview.inputs.docs.revision, 'r1');
    assert.deepEqual(await bytes('refs/live.json'), liveBefore, 'live unchanged');

    // Both kinds of change reach the next preview: an edited local file and a newer upstream revision.
    await writeFile(path.join(content, 'help.md'), (await readFile(path.join(content, 'help.md'), 'utf8')).replace('Help for site M.', 'Help, edited locally.'));
    await docs('r2', 'Docs version two.');
    const second = await run({ pages: null, syncFirst: ['docs'], scope: 'site' });
    assert.equal(second.state, 'succeeded', second.message);
    stored = await previewBodies();
    assert.deepEqual(Object.keys(stored.bodies).sort(), ['/', '/docs/a', '/help', '/questions']);
    assert.match(stored.bodies['/docs/a'], /Docs version two\./);
    assert.match(stored.bodies['/help'], /Help, edited locally\./);
    view = (await client.get('/api/sites/m/release')).json;
    assert.equal(view.preview.release, stored.release);
    assert.equal(view.preview.inputs.docs.revision, 'r2');
    assert.deepEqual(await bytes('refs/live.json'), liveBefore, 'live unchanged');

    // A failing sync: the preview step is not run; refs/preview.json is byte-identical and the older preview is still shown.
    const previewRef = await bytes('refs/preview.json');
    await writeFile(path.join(content, 'help.md'), (await readFile(path.join(content, 'help.md'), 'utf8')).replace('Help, edited locally.', 'Help, edited again.'));
    await docs('r3', 'Docs version three.', { fail: true });
    const failed = await run({ pages: null, syncFirst: ['docs'], scope: 'site' });
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.steps.map((s) => [s.kind, s.state]), [['sync', 'failed'], ['preview', 'skipped']]);
    assert.deepEqual(failed.progress.map((s) => `${s.id}:${s.state}`), ['fetching:failed']);
    assert.deepEqual(await bytes('refs/preview.json'), previewRef, 'refs/preview.json byte-identical');
    const kept = await previewBodies();
    assert.equal(kept.release, stored.release);
    assert.match(kept.bodies['/help'], /Help, edited locally\./, 'the older preview content, not the newer local edit');
    view = (await client.get('/api/sites/m/release')).json;
    assert.equal(view.preview.release, stored.release, 'the older preview is still the one shown');
    assert.equal(view.lastAttempt.outcome, 'failed');
    assert.equal(view.lastAttempt.step, 'fetching');
    assert.deepEqual(await bytes('refs/live.json'), liveBefore, 'live unchanged');

    // Contrast: without `scope` ("Sync & preview" of one source) only that source's pages are prepared.
    await docs('r4', 'Docs version four.');
    const narrow = await run({ pages: null, syncFirst: ['docs'] });
    assert.equal(narrow.state, 'succeeded', narrow.message);
    view = (await client.get('/api/sites/m/release')).json;
    assert.deepEqual(view.preview.previewed, [view.pages.find((page) => page.path === '/docs/a').pageId]);
  });
});

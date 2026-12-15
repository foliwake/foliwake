// The first preview of a site created without code, over a folder store: the code the preview brings
// becomes release 1 (code and no pages), and the pages are previewed on it. Without code the refusal
// names the missing release and the step that makes it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { createWorkspace } from '../integration/helpers.js';
import { asRole } from './helpers.js';

const run = promisify(execFile);
const LINKS = {
  schema: 'foliwake-references/1',
  render: 'term',
  pattern: '^[a-z]+$',
  sets: { '*': { home: { label: { en: 'Home' }, href: '/' } } },
};

const pageOf = (body) => ({
  path: 'index.md',
  data: Buffer.from(`---\nid: home\npath: /\ntitle: Home\n---\n\n# Home\n\n${body}\n`).toString('base64'),
});

async function bundleOf(workspace, file) {
  await run('git', ['bundle', 'create', '--quiet', file, 'HEAD'], { cwd: workspace.cwd });
  const bundle = (await readFile(file)).toString('base64');
  return { bundle, commit: await workspace.git('rev-parse', 'HEAD') };
}

describe('the first preview of a site without code', { timeout: 180_000 }, () => {
  let dir;
  let workspace;
  let code;
  let runtime;
  let core;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-first-preview-'));
    workspace = await createWorkspace();
    code = await bundleOf(workspace, path.join(dir, 'code.bundle'));
    const configFile = path.join(dir, 'foliwake.config.json');
    const storage = { endpoint: pathToFileURL(path.join(dir, 'storage')).href, bucket: '{site}', createBucket: true };
    const config = {
      version: 1,
      addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' },
      sites: [],
      provisioning: { sitesDir: 'sites', stateDir: 'state', storage },
    };
    await writeFile(configFile, JSON.stringify(config));
    runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
    core = createCaller(runtime, { grant: asRole('acme', 'admin') });
  });
  afterEach(async () => {
    await workspace.git('reset', '--quiet', '--hard', code.commit);
  });
  after(async () => {
    try {
      if (runtime) await closeCore(runtime);
    } finally {
      await workspace?.remove();
      await rm(dir, { recursive: true, force: true });
    }
  });

  const wait = ({ site, id }) => core.operations.wait({ site, id, until: 'commit', timeoutMs: 60_000 });
  const succeeded = (operation) => {
    assert.equal(operation.state, 'succeeded', JSON.stringify([operation.error, operation.result]).slice(0, 2000));
    return operation;
  };

  async function siteWithoutCode(site, body = 'First words.') {
    const created = succeeded(await wait(await core.sites.create({ site, expect: { absent: true } })));
    assert.deepEqual(created.result.releaseOne, { state: 'waiting' });
    const push = { site, source: 'content', files: [pageOf(body)], expect: { selected: null } };
    return wait(await core.sources.push(push));
  }

  const preview = async (site, options = {}) =>
    wait(await core.channels.preview({ site, pages: null, expect: { preview: null }, ...options }));

  test('the code it brings becomes release 1, and the page is previewed and published on it', async () => {
    succeeded(await siteWithoutCode('fresh'));
    const first = succeeded(await preview('fresh', { code }));

    const status = await core.sites.status({ site: 'fresh' });
    assert.equal(status.live.generation, 1, 'release 1');
    assert.equal(status.preview.site_release, first.result.siteRelease);
    assert.equal(status.preview.code_release, status.live.code_release, 'the preview runs on the code of release 1');
    const changes = await core.channels.changes({ site: 'fresh', preview: first.result.siteRelease });
    assert.deepEqual(
      changes.pages.map((page) => [page.id, page.change]),
      [['home', 'new']],
      'release 1 holds no pages: the page is not live yet',
    );

    const again = succeeded(await preview('fresh', { code, expect: { preview: first.result.siteRelease } }));
    assert.equal((await core.sites.status({ site: 'fresh' })).live.generation, 1, 'a later preview changes no live');
    const publication = { site: 'fresh', pages: ['home'], expect: { preview: again.result.siteRelease } };
    succeeded(await wait(await core.channels.publish(publication)));
    assert.equal((await core.sites.status({ site: 'fresh' })).live.generation, 2);
  });

  test('a link of a reference kind passes the push, and the preview resolves it with the table it brings', async () => {
    await mkdir(workspace.file('references'), { recursive: true });
    await workspace.write('references/go.json', JSON.stringify(LINKS));
    await workspace.commit('A link table');
    const withLinks = await bundleOf(workspace, path.join(dir, 'links.bundle'));
    const synced = succeeded(await siteWithoutCode('linked', 'Back [home](go:home).'));
    const warnings = synced.result.results[0].diagnostics.map(({ code, severity }) => [code, severity]);
    assert.deepEqual(warnings, [['REFERENCE_UNKNOWN', 'warning']], 'said, not refused: the kinds are not known yet');
    const strict = succeeded(await preview('linked', { code }));
    assert.match(strict.result.message, /left out of the preview: home/, 'code without the kind: a bad link as ever');
    const expect = { preview: strict.result.siteRelease };
    const previewed = succeeded(await preview('linked', { code: withLinks, expect }));
    assert.equal(previewed.result.message, null, 'with the table the page is in the preview');
  });

  test('without code it is refused: no release yet, and the step that makes one', async () => {
    succeeded(await siteWithoutCode('bare'));
    const refused = await preview('bare');
    assert.equal(refused.state, 'failed');
    assert.equal(refused.error.code, 'SITE_NO_RELEASE');
    assert.match(refused.error.message, /has no release yet/);
    assert.match(refused.error.message, /foliwake code prepare/);
    assert.doesNotMatch(refused.error.message, /another site/);
  });

  test('code that cannot be prepared makes no release; the next preview with good code does', async () => {
    await workspace.write('site.yaml', 'version: 1\nauthoring: blocks-v9\n');
    await workspace.commit('An invalid site.yaml');
    const bad = await bundleOf(workspace, path.join(dir, 'bad.bundle'));
    succeeded(await siteWithoutCode('retry'));
    const refused = await preview('retry', { code: bad });
    assert.equal(refused.state, 'failed');
    assert.equal(refused.error.code, 'CODE_RELEASE_INVALID');
    assert.match(refused.error.message, /^The pushed code could not be prepared: .*site\.yaml/);
    succeeded(await preview('retry', { code }));
  });
});

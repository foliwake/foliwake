// The first preview of a site created without code, over a folder store: the code the preview brings
// becomes release 1 (code and no pages), and the pages are previewed on it. Without code the refusal
// names the missing release and the step that makes it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { after, afterEach, before, describe, test } from 'node:test';

import { codelessSites, succeeded } from './first-preview-site.js';
import { asRole, coreErrorOf } from './helpers.js';

const LINKS = {
  schema: 'foliwake-references/1',
  render: 'term',
  pattern: '^[a-z]+$',
  sets: { '*': { home: { label: { en: 'Home' }, href: '/start' } } },
};

describe('the first preview of a site without code', { timeout: 180_000 }, () => {
  let sites;
  let core;
  let code;
  let preview;
  before(async () => {
    sites = await codelessSites();
    ({ core, code, preview } = sites);
  });
  afterEach(() => sites.workspace.git('reset', '--quiet', '--hard', code.commit));
  after(() => sites?.close());

  const codeWithLinks = async () => {
    await mkdir(sites.workspace.file('references'), { recursive: true });
    await sites.workspace.write('references/go.json', JSON.stringify(LINKS));
    await sites.workspace.commit('A link table');
    return sites.bundle();
  };
  const selectedOf = async (site) => (await core.sources.list({ site })).sources[0].selected.snapshot;
  /** The HTML of the one page in the site's preview. */
  async function previewedBody(site, release) {
    const store = await sites.storeOf(site);
    const json = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
    const { content_release: content } = await json(`preview/site-releases/${release}.json`);
    const { entries } = await json(`preview/content-releases/${content}.json`);
    return (await store.get(`preview/blobs/sha256/${entries['/'].body.slice(7)}`)).body.toString('utf8');
  }

  test('the code it brings becomes release 1, and the page is previewed and published on it', async () => {
    succeeded(await sites.create('fresh'));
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
    succeeded(await sites.wait(await core.channels.publish(publication)));
    assert.equal((await core.sites.status({ site: 'fresh' })).live.generation, 2);
  });

  test('a link of a reference kind passes the first push, and the preview resolves it with its table', async () => {
    const withLinks = await codeWithLinks();
    const synced = succeeded(await sites.create('linked', 'Back [to the start](go:home).'));
    const warnings = synced.result.results[0].diagnostics.map(({ code: name, severity }) => [name, severity]);
    assert.deepEqual(warnings, [['REFERENCE_UNKNOWN', 'warning']], 'said, not refused: no kind is known yet');

    const strict = succeeded(await preview('linked', { code }));
    assert.match(strict.result.message, /left out of the preview: home/, 'code without the kind: a bad link as ever');
    const expect = { preview: strict.result.siteRelease };
    const previewed = succeeded(await preview('linked', { code: withLinks, expect }));
    const body = await previewedBody('linked', previewed.result.siteRelease);
    assert.match(body, /<a class="ref ref-go" data-ref="go:home" href="\/start"[^>]*>to the start<\/a>/);

    const again = await sites.push('linked', 'Again [to the start](go:home).', await selectedOf('linked'));
    assert.equal(again.state, 'failed', 'after release 1 the push is strict: live code does not declare the kind');
    assert.equal(again.error.code, 'CONTENT_URL_SCHEME');
  });

  test('a scheme that no code may allow, or that can be no kind, is refused at the first push too', async () => {
    const schemes = ['javascript', 'data', 'vbscript', 'file', `a${'b'.repeat(32)}`, 'no_kind'];
    for (const [index, scheme] of schemes.entries()) {
      const refused = await sites.create(`bad-${index}`, `A [link](${scheme}:value).`);
      assert.equal(refused.state, 'failed', scheme);
      assert.equal(refused.error.code, 'CONTENT_URL_SCHEME', scheme);
    }
  });

  test('without code it is refused: no release yet, and the step that makes one', async () => {
    succeeded(await sites.create('bare'));
    const refused = await preview('bare');
    assert.equal(refused.state, 'failed');
    assert.equal(refused.error.code, 'SITE_NO_RELEASE');
    assert.match(refused.error.message, /has no release yet/);
    assert.match(refused.error.message, /foliwake code prepare/);
    assert.equal(await sites.hasLive('bare'), false);
  });

  test('code that cannot be prepared makes no release; the next preview with good code does', async () => {
    await sites.workspace.write('site.yaml', 'version: 1\nauthoring: blocks-v9\n');
    await sites.workspace.commit('An invalid site.yaml');
    const bad = await sites.bundle();
    succeeded(await sites.create('retry'));
    const refused = await preview('retry', { code: bad });
    assert.equal(refused.state, 'failed');
    assert.equal(refused.error.code, 'CODE_RELEASE_INVALID');
    assert.match(refused.error.message, /^The pushed code could not be prepared: .*site\.yaml/);
    assert.equal(await sites.hasLive('retry'), false, 'no release was made');
    const bare = await preview('retry');
    assert.equal(bare.state, 'failed');
    assert.equal(bare.error.code, 'SITE_NO_RELEASE', 'the bindings exist now; the release is still missing');
    assert.match(bare.error.message, /foliwake code prepare/);
    succeeded(await preview('retry', { code }));
    assert.equal(await sites.hasLive('retry'), true);
  });

  test('who may: a developer without live access; not an author and not a CI key', async () => {
    succeeded(await sites.create('roles'));
    const request = { site: 'roles', pages: null, expect: { preview: null }, code };
    for (const role of ['author', 'ci']) {
      const { coreError } = await coreErrorOf(sites.as(asRole('acme', role)).channels.preview(request));
      assert.equal(coreError.code, 'ROLE_FORBIDS', role);
    }
    assert.equal(await sites.hasLive('roles'), false);
    succeeded(await preview('roles', { code }, sites.as(asRole('acme', 'developer'))));
    assert.equal(await sites.hasLive('roles'), true);
  });
});

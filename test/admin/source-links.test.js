// Original-source links (admin redesign C2, gap map §3.1b): the per-provider
// builders with valid and invalid settings, output validation (https only,
// no credentials, no query or fragment), self-hosted Git, Drupal list pages
// and the document convention, and the derivation from the current
// preview's snapshot manifest (or the identity binding) without any
// upstream call.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { drupalLink, gitMarkdownLink, googleDocsLink, safeLink, sourceLinkFor } from '../../dist/admin/source-links.js';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const DOC = '1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-xy';

describe('output validation', () => {
  test('https only (http only when allowed), no credentials; query and fragment removed', () => {
    assert.equal(safeLink('https://example.com/a?token=secret#frag'), 'https://example.com/a');
    assert.equal(safeLink('http://cms.localhost/node/1/edit'), null);
    assert.equal(safeLink('http://cms.localhost/node/1/edit', { allowHttp: true }), 'http://cms.localhost/node/1/edit');
    for (const bad of ['https://user:pass@example.com/', 'https://user@example.com/', 'javascript:alert(1)', 'file:///etc/passwd', 'ftp://example.com/', '/relative', 'https://exa mple.com/', 'not a url', 'https://example.com/\n']) {
      assert.equal(safeLink(bad, { allowHttp: true }), null, bad);
    }
  });
});

describe('Google Docs', () => {
  test('the document edit URL from a validated ID; a mapped tab opens that tab', () => {
    assert.deepEqual(googleDocsLink({ nativeId: DOC }), { url: `https://docs.google.com/document/d/${DOC}/edit`, provider: 'google-docs', reason: null });
    // Two pages from two tabs of one document get two different links.
    const first = googleDocsLink({ nativeId: `${DOC}#t.0` }).url;
    const second = googleDocsLink({ nativeId: `${DOC}#t.translation` }).url;
    assert.equal(first, `https://docs.google.com/document/d/${DOC}/edit?tab=t.0`);
    assert.equal(second, `https://docs.google.com/document/d/${DOC}/edit?tab=t.translation`);
    assert.notEqual(first, second);
  });

  test('an invalid tab gives no link (never a guessed or widened URL)', () => {
    for (const tab of ['', 't 0', 't.0&x=1', 't.0#y', 'a'.repeat(129), 't/0', '%74.0', 'tab=t.0?token=1']) {
      const { url, reason } = googleDocsLink({ nativeId: `${DOC}#${tab}` });
      if (tab === '') assert.equal(url, `https://docs.google.com/document/d/${DOC}/edit`, 'an empty tab is no tab');
      else {
        assert.equal(url, null, tab);
        assert.equal(reason, 'invalid', tab);
      }
    }
  });

  test('invalid or missing IDs give no link', () => {
    for (const nativeId of ['short', '../../etc/passwd', `${DOC}/../x`, 'a'.repeat(201), `${DOC}?x=1`, '']) {
      assert.equal(googleDocsLink({ nativeId }).url, null, nativeId);
    }
    assert.equal(googleDocsLink({ nativeId: 'short' }).reason, 'invalid');
    assert.equal(googleDocsLink({ nativeId: null }).reason, 'no-identity');
  });
});

describe('Git Markdown', () => {
  const page = { document: 'guides/start here.md', revision: COMMIT };

  test('github.com and gitlab.com: the file at the pinned commit, subfolder included, segments encoded', () => {
    assert.deepEqual(gitMarkdownLink({ repository: 'https://github.com/acme/site-content.git', branch: 'main', subfolder: 'docs/' }, page), {
      url: `https://github.com/acme/site-content/blob/${COMMIT}/docs/guides/start%20here.md`,
      provider: 'github',
      reason: null,
    });
    assert.equal(gitMarkdownLink({ repository: 'https://GitLab.com/group/sub/project', branch: 'main', provider: 'gitlab' }, { document: 'index.md', revision: COMMIT }).url, `https://gitlab.com/group/sub/project/-/blob/${COMMIT}/index.md`);
    assert.equal(gitMarkdownLink({ repository: 'https://github.com/acme/site', branch: 'main' }, { document: 'a.md', revision: 'f'.repeat(64) }).url, `https://github.com/acme/site/blob/${'f'.repeat(64)}/a.md`, 'SHA-256 repositories');
  });

  test('self-hosted Git hosts get no link', () => {
    assert.deepEqual(gitMarkdownLink({ repository: 'https://git.example.com/team/site', branch: 'main', provider: 'gitlab' }, page), { url: null, provider: 'gitlab', reason: 'self-hosted-git' });
    assert.equal(gitMarkdownLink({ repository: 'https://git.example.com/team/site', branch: 'main' }, page).reason, 'self-hosted-git');
  });

  test('invalid settings: credentials, query, fragment, percent-encoding, http, odd ports, wrong provider, bad paths', () => {
    for (const repository of [
      'https://user:token@github.com/acme/site',
      'https://token@github.com/acme/site',
      'https://github.com/acme/site?ref=x',
      'https://github.com/acme/site#readme',
      'https://github.com/acme/s%69te',
      'http://github.com/acme/site',
      'ssh://git@github.com/acme/site',
      'https://github.com:8443/acme/site',
      'https://github.com/acme',
      'https://github.com/acme/site/extra',
      'https://github.com/acme/../site',
      'https://github.com/ac me/site',
      42,
    ]) {
      assert.deepEqual(gitMarkdownLink({ repository, branch: 'main' }, page).url, null, String(repository));
      assert.equal(gitMarkdownLink({ repository, branch: 'main' }, page).reason, 'invalid', String(repository));
    }
    assert.equal(gitMarkdownLink({ repository: 'https://github.com/acme/site', provider: 'gitlab' }, page).reason, 'invalid', 'github.com read as GitLab');
    assert.equal(gitMarkdownLink({ repository: 'https://github.com/acme/site', provider: 'bitbucket' }, page).reason, 'invalid');
    assert.equal(gitMarkdownLink({ repository: 'https://github.com/acme/site', subfolder: '../outside' }, page).reason, 'invalid');
    for (const document of ['../secret.md', '/abs.md', 'a\\b.md', 'a//b.md', 'a/./b.md', 'x\u0000.md']) {
      assert.equal(gitMarkdownLink({ repository: 'https://github.com/acme/site' }, { document, revision: COMMIT }).reason, 'invalid', document);
    }
    assert.equal(gitMarkdownLink({ repository: 'https://github.com/acme/site' }, { document: 'a.md', revision: 'main' }).reason, 'invalid', 'a branch is not a pinned commit');
    assert.equal(gitMarkdownLink({ repository: 'https://github.com/acme/site' }, { document: null, revision: null }).reason, 'no-identity');
  });
});

describe('Drupal', () => {
  const settings = { baseUrl: 'https://cms.example.org/drupal/', languages: [{ langcode: 'en' }, { langcode: 'es', drupalPrefix: 'es-es' }, { langcode: 'de', drupalPrefix: '' }] };

  test('the node edit form from <langcode>/node-<nid>.md, with the language prefix', () => {
    assert.deepEqual(drupalLink(settings, { nativeId: 'x:en', document: 'en/node-42.md' }), { url: 'https://cms.example.org/drupal/en/node/42/edit', provider: 'drupal', reason: null });
    assert.equal(drupalLink(settings, { nativeId: null, document: 'es/node-7.md' }).url, 'https://cms.example.org/drupal/es-es/node/7/edit');
    assert.equal(drupalLink(settings, { nativeId: null, document: 'de/node-7.md' }).url, 'https://cms.example.org/drupal/node/7/edit', 'an empty prefix');
    assert.equal(drupalLink({ baseUrl: 'http://drupal.localhost:8080', languages: [{ langcode: 'en' }] }, { nativeId: null, document: 'en/node-1.md' }).url, 'http://drupal.localhost:8080/en/node/1/edit', 'http only because the configured base is http');
  });

  test('list pages and other documents get no link', () => {
    assert.equal(drupalLink(settings, { nativeId: 'list:en', document: 'en/list.md' }).reason, 'list-page');
    assert.equal(drupalLink(settings, { nativeId: 'list:en', document: null }).reason, 'list-page');
    for (const document of ['en/node-42.html', 'en/node-0.md', 'en/node-042.md', 'en/node-x.md', 'EN/node-1.md', '../en/node-1.md', 'en/sub/node-1.md', 'node-1.md', 'fr/node-1.md']) {
      assert.equal(drupalLink(settings, { nativeId: null, document }).url, null, document);
      assert.equal(drupalLink(settings, { nativeId: null, document }).reason, 'invalid', document);
    }
    assert.equal(drupalLink(settings, { nativeId: '0b7f4a52-1111-4222-8333-944455556666:en', document: null }).reason, 'no-identity');
  });

  test('invalid base URLs and prefixes', () => {
    for (const baseUrl of ['https://admin:pw@cms.example.org', 'https://cms.example.org/?q=1', 'https://cms.example.org/#x', 'ftp://cms.example.org', 'https://cms.example.org/a%20b', 'https://cms.example.org/a b', 'cms.example.org', null]) {
      assert.equal(drupalLink({ ...settings, baseUrl }, { nativeId: null, document: 'en/node-1.md' }).reason, 'invalid', String(baseUrl));
    }
    assert.equal(drupalLink({ ...settings, languages: [{ langcode: 'en', drupalPrefix: '../x' }] }, { nativeId: null, document: 'en/node-1.md' }).reason, 'invalid');
  });
});

describe('dispatch by plugin', () => {
  test('bundled providers only; local folders and community plugins get no link (never a filesystem path)', () => {
    assert.deepEqual(sourceLinkFor({ plugin: 'local-markdown', settings: { root: '/path/to/content' } }, { nativeId: 'about', document: 'about.md', revision: null }), { url: null, provider: 'local-markdown', reason: 'unsupported-provider' });
    assert.equal(sourceLinkFor({ plugin: '@fixture/foliwake-fixture-pages', settings: {} }, { nativeId: 'x', document: 'x.md', revision: null }).reason, 'unsupported-provider');
    assert.equal(sourceLinkFor({ plugin: 'google-docs', settings: {} }, { nativeId: DOC, document: null, revision: null }).provider, 'google-docs');
    assert.equal(sourceLinkFor({ plugin: 'git-markdown', settings: { repository: 'https://github.com/acme/site' } }, { nativeId: 'a', document: 'a.md', revision: COMMIT }).provider, 'github');
    assert.equal(sourceLinkFor({ plugin: 'drupal', settings: { baseUrl: 'https://cms.example.org', languages: [{ langcode: 'en' }] } }, { nativeId: 'x:en', document: 'en/node-3.md', revision: null }).url, 'https://cms.example.org/en/node/3/edit');
  });
});

describe('pageSourceLink: from the current preview’s snapshot manifest, else the identity binding (local state, no upstream)', () => {
  test('manifest item of the recorded preview inputs; binding fallback; unknown page; the preview records are the only bucket reads', async () => {
    const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');
    const { pageSourceLink } = await import('../../dist/admin/source-links.js');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-source-links-'));
    const SR = `sr_${'1'.repeat(32)}`;
    const SS = `ss_${'2'.repeat(32)}`;
    const digest = `sha256:${'3'.repeat(64)}`;
    try {
      const stateDir = path.join(dir, 'state');
      const snapshot = path.join(stateDir, 'sources', 'docs', 'snapshots', SS);
      await mkdir(snapshot, { recursive: true });
      const item = { native_id: 'start', page_id: 'start', path: '/start', document: 'guides/start.md', revision: COMMIT, digest, locations: { kind: 'identity', file: 'content/guides/start.md' } };
      await writeFile(path.join(snapshot, 'manifest.json'), JSON.stringify({ schema: 'source-snapshot/1', site: 's', source: 'docs', plugin: 'git-markdown', packageVersion: '1', normalizationVersion: '1', config_digest: digest, consistency: 'immutable-revision', revision: COMMIT, binding: 'https://github.com/acme/site#content', items: [item], files: {}, diagnostics: { warnings: 0 }, created_at: '2026-10-25T00:00:00Z' }));
      const dbPath = path.join(stateDir, 'state.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE operations (kind TEXT, state TEXT, intent TEXT, created_at TEXT, message TEXT)');
      db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, NULL)').run('preview', 'done', JSON.stringify({ target: { site_release: SR }, pages: ['start'], inputs: { docs: { snapshot: SS, sequence: 1, revision: COMMIT, selected_at: '2026-10-25T00:00:00Z' } } }), '2026-10-25T00:00:01Z');
      db.exec('CREATE TABLE source_bindings (site TEXT, source TEXT, native_id TEXT, page_id TEXT, basis TEXT, created_at TEXT)');
      db.prepare('INSERT INTO source_bindings VALUES (?, ?, ?, ?, ?, ?)').run('s', 'gd', `${DOC}#t.1`, 'gdoc', 'qualified', '2026-10-25T00:00:00Z');
      db.close();
      const site = {
        id: 's',
        missingCredentials: [],
        dbPath,
        stateDir,
        store: { endpoint: 'http://127.0.0.1:9', bucket: 'isolated', accessKeyId: 'fake-test-key', secretAccessKey: 'fake-test-secret' },
        sources: [
          { id: 'docs', plugin: 'git-markdown', settings: { repository: 'https://github.com/acme/site', branch: 'main', subfolder: 'content' } },
          { id: 'gd', plugin: 'google-docs', settings: {} },
        ],
      };
      // The bucket's preview records (ref, site release, content release), served by a stubbed global fetch (no network).
      const objects = {
        'refs/preview.json': { site_release: SR, generation: 1, committed_at: '2026-10-25T00:00:01Z' },
        [`preview/site-releases/${SR}.json`]: { content_release: 'cr_x', code_release: 'cd_x' },
        'preview/content-releases/cr_x.json': { entries: { '/start': { page_id: 'start', body: digest, metadata: { title: 'Start' }, media: [] } } },
      };
      const asked = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        assert.equal(url.hostname, '127.0.0.1', 'only the configured (stub) bucket is read');
        const key = url.pathname.replace(/^\/isolated\//, '');
        asked.push(key);
        return key in objects ? new Response(JSON.stringify(objects[key]), { status: 200, headers: { etag: '"t"', 'content-type': 'application/json' } }) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      };
      try {
        const options = { signal: AbortSignal.timeout(5000), timeoutMs: 5000 };
        assert.deepEqual(await pageSourceLink(site, 'start', options), { pageId: 'start', url: `https://github.com/acme/site/blob/${COMMIT}/content/guides/start.md`, provider: 'github', reason: null });
        assert.deepEqual(await pageSourceLink(site, 'gdoc', options), { pageId: 'gdoc', url: `https://docs.google.com/document/d/${DOC}/edit?tab=t.1`, provider: 'google-docs', reason: null }, 'live-only page: the identity binding (its mapped tab)');
        assert.deepEqual(await pageSourceLink(site, 'nobody', options), { pageId: 'nobody', url: null, provider: null, reason: 'no-identity' });
        assert.ok(asked.length > 0 && asked.every((key) => key.startsWith('refs/') || key.startsWith('preview/')), asked.join(', '));
        await assert.rejects(pageSourceLink({ ...site, missingCredentials: ['S3_KEY'] }, 'start', options), (e) => e.status === 422 && e.code === 'CREDENTIALS_MISSING');
      } finally {
        globalThis.fetch = realFetch;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

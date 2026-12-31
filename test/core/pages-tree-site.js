// A site whose preview and live releases are written straight into filesystem storage, for the Pages
// answers (pages.tree, pages.list, pages.search, channels.* with `select`): any number of pages, no
// build. Two sites, `acme` (organisation acme) and `other` (organisation other), share the storage
// folder layout but not their buckets. The publisher is a fake that records what it was asked.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { closeCore } from '../../dist/core/index.js';
import {
  codeFileKey,
  codeReleaseId,
  codeReleaseKey,
  contentReleaseKey,
  newSiteReleaseId,
  refKey,
  siteReleaseKey,
} from '../../dist/publish/records.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { ensureBucket, openStore, removeLocalBucket } from '../../dist/store/index.js';

export const HEADER = '/parts/header';

/**
 * A code release with these header and footer pages. `query`, `access`: the texts of query.yaml and access.yaml;
 * `head`: the site's icons.
 */
export function codeOf(chrome, { head, query, access, settings } = {}) {
  const shell = JSON.stringify({ chrome, head });
  const all = { 'shell.json': shell, 'query.yaml': query, 'access.yaml': access, 'site.yaml': settings };
  const texts = Object.entries(all).filter(([, text]) => text !== undefined);
  const files = Object.fromEntries(texts.map(([name, text]) => [name, digestBytes(Buffer.from(text))]));
  const record = { schema: 'code-release/1', html_contract: 2, shell: 'shell.json', files };
  return { id: codeReleaseId(record), record, texts };
}

export const CODE = codeOf({ header: HEADER }).id;
export const SECRET_WORD = 'acme-private-bucket-word';

const hex = (bytes) => randomBytes(bytes).toString('hex');
const bytesOf = (value) => Buffer.from(JSON.stringify(value));

/** One content entry; `body` decides whether two renderings are the same. */
function entryOf(page, prefix) {
  const metadata = { title: page.title ?? null, description: null, components: [] };
  if (page.fields) metadata.fields = page.fields;
  Object.assign(metadata, page.bindings);
  return {
    page_id: page.id,
    body: `sha256:${page.body ?? 'same'}`,
    metadata,
    media: page.media ? page.media.map((key) => `${prefix}${key}`) : [],
    source_digest: `sha256:${page.source ?? page.body ?? 'same'}`,
  };
}

async function storageOf(dir, bucket) {
  const config = { endpoint: pathToFileURL(dir).href, bucket, region: 'local' };
  const store = openStore(config);
  await ensureBucket(store);
  return { config, store };
}

function writerOf(store) {
  async function put(key, value) {
    const bytes = bytesOf(value);
    const old = await store.get(key);
    const result =
      old.status === 'ok' ? await store.putIfMatch(key, bytes, old.token) : await store.putCreateOnly(key, bytes);
    assert.ok(['ok', 'created'].includes(result.status), `${key}: ${result.status}`);
  }
  /** Stores a code release (codeOf). */
  async function writeCode({ id, record, texts }) {
    await put(codeReleaseKey(id), record);
    for (const [name, text] of texts) await store.putCreateOnly(codeFileKey(id, name), Buffer.from(text));
  }
  /**
   * Writes a release of `pages` on `channel` and points the channel's ref at it; answers its ID. `record`: more fields
   * of the site release.
   */
  async function release(channel, pages, { update = null, code = CODE, contract = 2, record = {} } = {}) {
    const prefix = channel === 'preview' ? 'preview/' : '';
    const id = newSiteReleaseId();
    const cr = `cr_${hex(32)}`;
    const entries = Object.fromEntries(pages.map((page) => [page.path, entryOf(page, prefix)]));
    await put(contentReleaseKey(cr, prefix), { schema: 'content-release/1', html_contract: contract, entries });
    const operation = { id: `op_${hex(16)}`, kind: channel === 'preview' ? 'preview' : 'content_publish', pages: [] };
    const site = { schema: 'site-release/1', content_release: cr, code_release: code, operation, ...record };
    if (update) site.preview_update = update;
    await put(siteReleaseKey(id, prefix), site);
    const committed = { operation: operation.id, committed_at: '2026-01-05T09:00:00Z' };
    await put(refKey(channel), { schema: 'site-ref/1', channel, generation: 1, site_release: id, ...committed });
    return id;
  }
  return { store, put, writeCode, release };
}

/** The fake publisher: answers `noop` and records each request. */
function fakeContent(requests) {
  return async (site, request) => {
    requests.push({ site, ...request });
    return { result: { operationId: `op_${hex(16)}`, state: 'noop' }, inputs: {}, warnings: [] };
  };
}

function runtimeOf({ dir, sites, requests, settings }) {
  return {
    logDetail() {},
    async sites() {
      return Object.entries(sites).map(([id, site]) => ({
        id,
        org: site.org,
        privateValues: { words: [SECRET_WORD] },
      }));
    },
    async siteSettings(id) {
      const stateDir = path.join(dir, 'state', id);
      return {
        id,
        store: sites[id].config,
        configFile: 'test.json',
        stateDir,
        dbPath: path.join(stateDir, 'state.db'),
        sources: [{ id: 'content', plugin: 'git-markdown' }],
        settleDelayMs: 0,
        previewUrl: 'https://preview.example.com',
        liveUrl: 'https://www.example.com',
        previewBaseHost: 'preview.example.net',
        liveHosts: ['www.example.com'],
        ...settings,
      };
    },
    runContent: fakeContent(requests),
  };
}

export async function pagesTreeSite() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-pages-tree-'));
  const sites = { acme: { org: 'acme' }, other: { org: 'other' } };
  for (const id of Object.keys(sites)) Object.assign(sites[id], await storageOf(dir, `bucket-${id}`));
  const requests = [];
  const settings = {};
  const runtime = runtimeOf({ dir, sites, requests, settings });
  const acme = writerOf(sites.acme.store);
  const other = writerOf(sites.other.store);
  await acme.writeCode(codeOf({ header: HEADER }));
  return {
    runtime,
    requests,
    /** More settings of every site, for a test to change. */
    settings,
    acme,
    other,
    async close() {
      await closeCore(runtime);
      for (const site of Object.values(sites)) await removeLocalBucket(site.store);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A lessons-like site: a home page, a header, `/lessons` with its own page, two languages under each lesson
 * of `topics` topics, and a single-child chain `/handbook/appendix/forms/<n>`.
 */
export function lessonPages({ topics = 3, lessons = 2, langs = ['ru', 'en'] } = {}) {
  const pages = [
    { id: 'home', path: '/', title: 'Home' },
    { id: 'header', path: HEADER, title: 'Header' },
    { id: 'lessons', path: '/lessons', title: 'Lessons' },
  ];
  for (let t = 0; t < topics; t += 1) {
    for (let l = 0; l < lessons; l += 1) {
      for (const lang of langs) {
        const id = `t${t}-l${l}-${lang}`;
        pages.push({
          id,
          path: `/lessons/ge/topic-${t}/lesson-${l}/${lang}`,
          title: `Topic ${t} lesson ${l} (${lang})`,
        });
      }
    }
  }
  for (let n = 0; n < 2; n += 1)
    pages.push({ id: `form-${n}`, path: `/handbook/appendix/forms/${n}`, title: `Form ${n}` });
  return pages;
}

/** `pages` with the named ones edited (another body). */
export const edited = (pages, ids) =>
  pages.map((page) => (ids.includes(page.id) ? { ...page, body: `edit-${page.id}` } : page));

import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  canonicalBytes,
  codeFileKey,
  codeProvenanceKey,
  codeProvenanceRecord,
  codeReleaseId,
  contentReleaseId,
  contentReleaseRecord,
  HTML_CONTRACT,
  liveRefRecord,
  newOperationId,
  newSiteReleaseId,
  putCodeRelease,
  putContentRelease,
  putSiteRelease,
  siteReleaseKey,
} from '@foliwake/versioned-repository/foliwake-records';
import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { buildCodeRelease } from '../../dist/publish/code.js';
import { readReleaseRedirects } from '../../dist/redirects/object.js';
import { dbIn, makeWorkspace, open, readJson } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';

const config = 'version: 1\nredirects:\n  from:\n    - path: moves.csv\n';

export async function code(store, cwd, suffix = '', { access, settings = config } = {}) {
  const inputs = new Map();
  for (const root of ['scripts', 'styles', 'components']) {
    for (const file of await readdir(path.join(cwd, root), { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const name = path.join(file.parentPath, file.name);
      inputs.set(path.relative(cwd, name), await readFile(name));
    }
  }
  inputs.set('site.yaml', Buffer.from(settings + suffix));
  if (access) inputs.set('access.yaml', Buffer.from(access));
  const build = await buildCodeRelease({ inputs, htmlContract: HTML_CONTRACT });
  assert.ok(build.record, JSON.stringify(build.problems));
  const id = codeReleaseId(build.record);
  for (const [name, bytes] of build.files) await store.putCreateOnly(codeFileKey(id, name), bytes);
  await putCodeRelease(store, id, build.record);
  const sha = id.slice(3, 43);
  const sourceRevision = 'git:' + sha;
  await store.putCreateOnly(codeProvenanceKey(id, sha), canonicalBytes(codeProvenanceRecord(id, sourceRevision)));
  return { codeRelease: id, sourceRevision };
}

export async function seed(store, cwd, files) {
  const { codeRelease, sourceRevision } = await code(store, cwd, '', files);
  const content = contentReleaseRecord({}, HTML_CONTRACT);
  const cr = contentReleaseId(content);
  await putContentRelease(store, 'live', cr, content);
  const siteRelease = newSiteReleaseId();
  const operation = newOperationId();
  const committedAt = new Date().toISOString();
  const site = 'local';
  await putSiteRelease(store, 'live', siteRelease, {
    schema: 'site-release/1',
    site,
    parent: null,
    code_release: codeRelease,
    content_release: cr,
    html_contract: HTML_CONTRACT,
    created_at: committedAt,
    source_revision: sourceRevision,
    operation: { id: operation, kind: 'code_release', pages: [] },
  });
  const ref = liveRefRecord({ site, generation: 1, siteRelease, operation, committedAt });
  await store.putCreateOnly('refs/live.json', canonicalBytes(ref));
  return siteRelease;
}

export function committed(result) {
  assert.ok(result.siteRelease, JSON.stringify(result));
  return result.siteRelease;
}

export async function workspace(t, redirectDelivery = async () => true, extra = {}) {
  const cwd = await makeWorkspace({ git: false, content: false });
  const root = path.join(cwd, 'content');
  const { files, store = createMemoryStore(), ...overrides } = extra;
  const initial = await seed(store, cwd, files);
  const options = { purger: null, redirects: { delivery: redirectDelivery }, ...overrides };
  const publisher = await open(cwd, store, options);
  const competing = async (beforeCas) => {
    const hooks = { beforeCas };
    const other = await open(cwd, store, { ...options, hooks, dbPath: dbIn(cwd, 'other.sqlite') });
    t.after(() => other.close());
    return other;
  };
  t.after(() => publisher.close());
  const table = (text) => writeFile(path.join(root, 'moves.csv'), 'Source,Destination,Status\n' + text);
  const page = (id, title = id) => writePage(root, id + '.md', { id, title, pagePath: '/' + id });
  await page('new');
  await table('/old,/new,');
  const release = async (channel = 'live') => {
    const ref = await readJson(store, 'refs/' + channel + '.json');
    const prefix = channel === 'live' ? '' : 'preview/';
    const sr = await readJson(store, siteReleaseKey(ref.site_release, prefix));
    const redirects = await readReleaseRedirects(store, prefix, sr);
    return { sr, rules: redirects?.rules };
  };
  const publish = (preview, pages = [], options = {}) =>
    publisher.publish({ pages, expect: { preview }, includeRedirects: true, ...options });
  const prepareCode = (suffix, inputs = files) => code(store, cwd, suffix, inputs);
  return { cwd, store, publisher, initial, page, table, publish, release, prepareCode, competing };
}

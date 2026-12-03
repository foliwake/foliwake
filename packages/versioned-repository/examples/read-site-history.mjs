// Read a Foliwake site's published history with the raw reader.
//
//   node examples/read-site-history.mjs
//
// To have something to read, the example first writes a tiny site (two pages, three live releases)
// into a fresh filesystem store with the format helpers, the way Foliwake's publisher lays it out. Then it
// reads it back as any consumer would: the live ref, the chain of site releases, and one page.
// The store is created in a temporary directory and deleted at the end.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';
import {
  JSON_TYPE,
  HTML_TYPE,
  blobKey,
  contentReleaseId,
  contentReleaseKey,
  HTML_CONTRACT,
  contentReleaseRecord,
  createRawReader,
  liveRefRecord,
  newOperationId,
  newSiteReleaseId,
  refKey,
  siteReleaseKey,
} from '@foliwake/versioned-repository/foliwake-records';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

const SITE = 'example';
const CODE_RELEASE = `cd_${'0'.repeat(64)}`;

// ---------------------------------------------------------------- writing (what a publisher does)

async function publish(store, pages, { parent, generation, refToken, at }) {
  const entries = {};
  for (const [pagePath, { title, html }] of Object.entries(pages)) {
    const body = digestBytes(html);
    await store.putCreateOnly(blobKey(body), Buffer.from(html), HTML_TYPE); // content-addressed: 'exists' is fine
    entries[pagePath] = { page_id: pagePath, body, metadata: { title, description: null, components: [] }, media: [], source_digest: body };
  }
  const content = contentReleaseRecord(entries, HTML_CONTRACT);
  const cr = contentReleaseId(content);
  await store.putCreateOnly(contentReleaseKey(cr), canonicalBytes(content), JSON_TYPE);
  const sr = newSiteReleaseId();
  const operation = { id: newOperationId(), kind: 'content_publish', pages: Object.keys(pages) };
  const release = { schema: 'site-release/1', site: SITE, content_release: cr, code_release: CODE_RELEASE, html_contract: content.html_contract, parent, operation, created_at: at };
  await store.putCreateOnly(siteReleaseKey(sr), canonicalBytes(release), JSON_TYPE);
  const ref = canonicalBytes(liveRefRecord({ site: SITE, generation, siteRelease: sr, operation: operation.id, committedAt: at }));
  // The ref is the only mutable object: the first one is create-only, later ones are conditional.
  const put = refToken ? await store.putIfMatch(refKey('live'), ref, refToken, JSON_TYPE) : await store.putCreateOnly(refKey('live'), ref, JSON_TYPE);
  return { sr, token: put.token };
}

// ---------------------------------------------------------------- reading (any consumer)

/** The live chain, newest first: { id, pages, createdAt }. The policy for bad data is the caller's. */
async function readHistory(reader) {
  const ref = await reader.readRefRecord('live');
  if (ref.status === 'missing') return [];
  if (ref.status === 'invalid-json') throw ref.error; // keep the original SyntaxError
  const chain = [];
  for (let id = ref.value.site_release; id; ) {
    const got = await reader.readSiteReleaseRecord('live', id);
    if (got.status !== 'ok') throw new Error(`site release ${id}: ${got.status}`);
    chain.push({ id, pages: got.value.operation.pages, createdAt: got.value.created_at, contentRelease: got.value.content_release });
    id = got.value.parent;
  }
  return chain;
}

const temp = mkdtempSync(path.join(os.tmpdir(), 'versioned-repository-example-'));
try {
  const store = createFilesystemStore({ root: path.join(temp, 'store') });
  let last = await publish(store, { '/': { title: 'Home', html: '<h1>Hello</h1>' } }, { parent: null, generation: 1, at: '2026-10-27T09:00:00.000Z' });
  last = await publish(store, { '/': { title: 'Home', html: '<h1>Hello</h1>' }, '/about': { title: 'About', html: '<h1>About us</h1>' } }, { parent: last.sr, generation: 2, refToken: last.token, at: '2026-10-27T10:00:00.000Z' });
  last = await publish(store, { '/': { title: 'Home', html: '<h1>Hello again</h1>' }, '/about': { title: 'About', html: '<h1>About us</h1>' } }, { parent: last.sr, generation: 3, refToken: last.token, at: '2026-10-27T11:00:00.000Z' });

  const reader = createRawReader(store);
  const history = await readHistory(reader);
  console.log(`live history: ${history.length} releases`);
  history.forEach((release, index) => console.log(`  ${history.length - index}. ${release.createdAt}  pages: ${release.pages.join(', ')}`));

  const content = await reader.readContentReleaseRecord('live', history[0].contentRelease);
  const home = await reader.readObjectRaw(blobKey(content.value.entries['/'].body));
  console.log(`current home page: ${home.body.toString('utf8')}`);
  console.log(`absent ref on preview: ${(await reader.readRefRecord('preview')).status}`);
  store.close();
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log('read-site-history: done');

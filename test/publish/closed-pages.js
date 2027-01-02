// Sites with closed blocks for publisher tests: code that has `readers`, and records of pages with a full version.
import './../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  blobKey,
  contentReleaseId,
  contentReleaseKey,
  contentReleaseRecord,
  newSiteReleaseId,
  siteReleaseKey,
} from '../../dist/publish/records.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { commitCode, git, live, setup } from './helpers.js';
import { done } from './settings-listener.js';

export const CLUB = 'club.read';
export const GOLD = 'club.gold';
export const SECRET = 'The front reeds may soften.';

/** site.yaml with the site's right and more lines; `right` null: a site without `readers`. */
export const siteYaml = (right, more = '') =>
  `version: 1\n${right === null ? '' : `readers: { right: ${right} }\n`}${more}`;

/** A site whose installation answers for every reader level, with live code of the sample folder. */
export async function readySite(t, options = {}) {
  const site = await setup({ purger: null, settingsDelivery: async () => null, ...options });
  t.after(() => site.publisher.close());
  return site;
}

/** Commits site.yaml (and the other code of the folder) and prepares a code release from it. */
export async function preparedCode({ ws, publisher }, yaml) {
  await writeFile(path.join(ws, 'site.yaml'), yaml);
  git(ws, 'add', 'site.yaml');
  commitCode(ws, 'site');
  return done(await publisher.prepareCode()).codeRelease;
}

export async function releasedCode(site, yaml) {
  const codeRelease = await preparedCode(site, yaml);
  done(await site.publisher.promoteCode({ codeRelease }));
  return codeRelease;
}

/** Live as it would be with the page at `pagePath` closed: a new release that gives its entry a full version. */
export async function closeLivePage(store, pagePath, right = CLUB) {
  const { ref, sr, cr } = await live(store);
  const bytes = Buffer.from(`<h1>Page</h1>\n<p>${SECRET}</p>`);
  const full = { right, body: digestBytes(bytes) };
  await store.putCreateOnly(blobKey(full.body), bytes, 'text/html; charset=utf-8');
  const entries = { ...cr.entries, [pagePath]: { ...cr.entries[pagePath], full } };
  const record = contentReleaseRecord(entries, cr.html_contract);
  const content = contentReleaseId(record);
  await store.putCreateOnly(contentReleaseKey(content), canonicalBytes(record), 'application/json');
  const release = newSiteReleaseId();
  const next = { ...sr, content_release: content, parent: ref.site_release };
  await store.putCreateOnly(siteReleaseKey(release), canonicalBytes(next), 'application/json');
  const { token } = await store.get('refs/live.json');
  const moved = { ...ref, generation: ref.generation + 1, site_release: release };
  const written = await store.putIfMatch('refs/live.json', canonicalBytes(moved), token, 'application/json');
  assert.equal(written.status, 'ok');
  return full;
}

/** Runs `refused` and checks its code, and that it moved no reference; returns its message. */
export async function refusal(store, code, refused) {
  const refs = ['refs/live.json', 'refs/preview.json'];
  const read = () => Promise.all(refs.map(async (key) => (await store.get(key)).body?.toString('utf8')));
  const before = await read();
  const result = await refused();
  assert.equal(result.code, code, JSON.stringify(result));
  assert.deepEqual(await read(), before, 'no reference moved');
  return result.message;
}

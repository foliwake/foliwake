// A generated site straight as a release: its entries, bodies and pictures in a store, live from one reference write.
// Publishing a large site page by page takes minutes; a test or a measurement wants it to be there already.
import { digestBytes } from '../../dist/shared/canonical.js';
import {
  HTML_TYPE,
  JSON_TYPE,
  LIVE_KEY,
  blobKey,
  canonicalBytes,
  contentReleaseId,
  contentReleaseKey,
  contentReleaseRecord,
  newOperationId,
  newSiteReleaseId,
  siteReleaseKey,
} from '../../dist/publish/records.js';
import { markdownOf, pictureBytes } from './site.mjs';

const hexOf = (digest) => digest.slice('sha256:'.length);

function metadataOf({ title, lang, fields }) {
  return { title, description: null, components: [], lang, authoring: null, fields };
}

/** The entry of a page as the publisher records one, and the objects it names. */
export function entryOf(site, page) {
  const pictures = page.pictures.map((picture) => {
    const bytes = pictureBytes(site, picture);
    return { key: `media/${hexOf(digestBytes(bytes))}.png`, bytes, type: 'image/png' };
  });
  const images = pictures.map(({ key }) => `<p><img src="/${key}" alt="" width="2" height="2"></p>`);
  const body = Buffer.from(`<h1 id="title">${page.title}</h1>\n${images.join('\n')}\n`);
  const entry = {
    page_id: page.id,
    body: digestBytes(body),
    metadata: metadataOf(page),
    media: pictures.map(({ key }) => key).sort(),
    source_digest: digestBytes(Buffer.from(markdownOf(page))),
  };
  return { entry, objects: [{ key: blobKey(entry.body), bytes: body, type: HTML_TYPE }, ...pictures] };
}

async function readJson(store, key) {
  const read = await store.get(key);
  if (read.status !== 'ok') throw new Error(`${key} is missing`);
  return { value: JSON.parse(read.body.toString('utf8')), token: read.token };
}

/** Makes `entries` live as the release after the current one, with the code live has now. */
async function commitLive(store, entries, live) {
  const content = contentReleaseRecord(entries, live.content.html_contract);
  const content_release = contentReleaseId(content);
  const operation = { id: newOperationId(), kind: 'content_publish', pages: [] };
  const id = newSiteReleaseId();
  const release = { ...live.release, content_release, parent: live.ref.value.site_release, operation };
  await store.putCreateOnly(contentReleaseKey(content_release), canonicalBytes(content), JSON_TYPE);
  await store.putCreateOnly(siteReleaseKey(id), canonicalBytes(release), JSON_TYPE);
  const generation = live.ref.value.generation + 1;
  const ref = { ...live.ref.value, generation, site_release: id, operation: operation.id };
  const written = await store.putIfMatch(LIVE_KEY, canonicalBytes(ref), live.ref.token, JSON_TYPE);
  if (written.status !== 'ok') throw new Error(`the reference was not written: ${written.status}`);
  return id;
}

/** Adds the pages of the site to what is live in the store, in one release. */
export async function putLive(store, site) {
  const ref = await readJson(store, LIVE_KEY);
  const { value: release } = await readJson(store, siteReleaseKey(ref.value.site_release));
  const { value: content } = await readJson(store, contentReleaseKey(release.content_release));
  const entries = { ...content.entries };
  for (const page of site.pages) {
    const { entry, objects } = entryOf(site, page);
    entries[page.path] = entry;
    for (const { key, bytes, type } of objects) await store.putCreateOnly(key, bytes, type);
  }
  return commitLive(store, entries, { ref, release, content });
}

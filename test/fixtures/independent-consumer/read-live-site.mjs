// An independent consumer of the storage library (R3 plan §4 P5): it imports nothing from the engine,
// only @foliwake/versioned-repository subpaths and Node built-ins. Given any Store holding a Foliwake
// site, it walks the committed live chain (refs/live.json → parent → …) and reads one page of the
// current release, with its own small policy for missing or malformed records.
import { blobKey, createRawReader } from '@foliwake/versioned-repository/foliwake-records';

/** Copies a `{ key: { contentType, base64 } }` object dump into `store` (create-only). */
export async function loadObjects(store, objects) {
  for (const [key, object] of Object.entries(objects)) {
    const put = await store.putCreateOnly(key, Buffer.from(object.base64, 'base64'), object.contentType ?? undefined);
    if (put.status !== 'created') throw new Error(`${key} was already present`);
  }
}

function value(result, what) {
  if (result.status === 'missing') throw new Error(`${what} is missing (${result.key})`);
  if (result.status === 'invalid-json') throw new Error(`${what} is not JSON (${result.key}): ${result.error.message}`);
  if (!result.value || typeof result.value !== 'object') throw new Error(`${what} is not a record (${result.key})`);
  return result.value;
}

/** The live chain, newest first, and the HTML of `pagePath` in the current release. */
export async function readLiveSite(store, { pagePath = '/' } = {}) {
  const reader = createRawReader(store);
  const ref = await reader.readRefRecord('live');
  if (ref.status === 'missing') return { chain: [], page: null };
  const head = value(ref, 'live ref');
  const chain = [];
  const seen = new Set();
  for (let id = head.site_release; id; ) {
    if (seen.has(id)) throw new Error(`cycle at ${id}`);
    seen.add(id);
    const release = value(await reader.readSiteReleaseRecord('live', id), `site release ${id}`);
    chain.push({ id, kind: release.operation?.kind ?? null, contentRelease: release.content_release, codeRelease: release.code_release });
    id = release.parent;
  }
  const content = value(await reader.readContentReleaseRecord('live', chain[0].contentRelease), 'content release');
  const entry = content.entries[pagePath];
  if (!entry) return { chain, generation: head.generation, page: null };
  const html = await reader.readObjectRaw(blobKey(entry.body));
  return { chain, generation: head.generation, page: { path: pagePath, title: entry.metadata.title, html: html.status === 'ok' ? html.body.toString('utf8') : null } };
}

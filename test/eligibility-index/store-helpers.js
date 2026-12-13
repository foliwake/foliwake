// Helpers of the publisher-side eligibility tests: an independent walk of a channel's committed history (the
// oracle: what the origin's walk proves, written here from contract §2.1, sharing no code with the publisher),
// a full read of a release's index through the strict parser, and synthetic histories in a memory store.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';
import { buildEligibilityIndex, parseRoot, parseShard } from '@foliwake/release-formats/eligibility';

import { SITE } from './helpers.js';

const prefixOf = (channel) => (channel === 'preview' ? 'preview/' : '');

export async function getJson(store, key) {
  const got = await store.get(key);
  if (got.status !== 'ok') throw new Error(`missing ${key}`);
  return JSON.parse(got.body.toString('utf8'));
}

/** The sets of `channel` the whole chain from `head` proves, by contract §2.1 and the walk's code rule. */
export async function walkSets(store, channel, head) {
  const prefix = prefixOf(channel);
  const sets = { code: new Set(), media: new Set(), ...(channel === 'preview' ? { 'preview/media': new Set() } : {}) };
  for (let id = head; id;) {
    const sr = await getJson(store, `${prefix}site-releases/${id}.json`);
    const cr = await getJson(store, `${prefix}content-releases/${sr.content_release}.json`);
    for (const entry of Object.values(cr.entries)) {
      for (const key of entry.media) {
        if (/^media\/[0-9a-f]{64}\.[a-z0-9]+$/.test(key)) sets.media.add(key.slice('media/'.length));
        else if (channel === 'preview' && /^preview\/media\/[0-9a-f]{64}\.[a-z0-9]+$/.test(key))
          sets['preview/media'].add(key.slice('preview/media/'.length));
      }
    }
    if (channel === 'live' || sr.preview_update === 'migration') sets.code.add(sr.code_release);
    id = sr.parent;
  }
  return Object.fromEntries(Object.entries(sets).map(([name, set]) => [name, [...set].sort()]));
}

/** Every member of every set of the root at `digest`, read from the store through the strict parser. */
export async function readIndex(store, channel, digest, site = SITE) {
  const key = (d) => `${prefixOf(channel)}eligibility/sha256/${d.slice('sha256:'.length)}`;
  const rootBytes = (await store.get(key(digest))).body;
  const root = parseRoot(rootBytes, { digest, site, channel });
  assert.ok(root.ok, root.message);
  const sets = {};
  for (const [set, entry] of Object.entries(root.value.sets)) {
    const members = [];
    for (const [shard, shardDigest] of entry.shards.entries()) {
      if (shardDigest === null) continue;
      const parsed = parseShard((await store.get(key(shardDigest))).body, {
        digest: shardDigest,
        set,
        ...entry,
        shard,
      });
      assert.ok(parsed.ok, `${set}/${shard}: ${parsed.message}`);
      members.push(...parsed.value.members);
    }
    sets[set] = members;
    assert.equal(entry.count, members.length, `count of ${set}`);
  }
  return { root: root.value, rootBytes, sets };
}

/** index(head) == walk(head), and the root's bytes are the canonical root of that set. */
export async function assertIndexMatchesWalk(store, channel, head, ownSite = undefined, message = '') {
  const prefix = prefixOf(channel);
  const sr = await getJson(store, `${prefix}site-releases/${head}.json`);
  const site = ownSite ?? sr.site;
  assert.ok(sr.eligibility?.root, `${message} ${head} names a root: ${JSON.stringify(sr.eligibility)}`);
  const expected = await walkSets(store, channel, head);
  const index = await readIndex(store, channel, sr.eligibility.root, site);
  assert.deepEqual(index.sets, expected, `${message} index == walk at ${head}`);
  const canonical = buildEligibilityIndex({ site, channel, sets: expected });
  assert.equal(canonical.status, 'indexed');
  assert.equal(canonical.root.digest, sr.eligibility.root, `${message} the root is the canonical root of its sets`);
  return { sr, expected };
}

// ---------------------------------------------------------------- synthetic histories

export const newSrId = () => `sr_${randomBytes(16).toString('hex')}`;
export const newCodeId = () => `cd_${randomBytes(32).toString('hex')}`;
export const newMediaKey = (ext = 'png') => `media/${randomBytes(32).toString('hex')}.${ext}`;

/** A content release of the given media keys, one page each; returns its id, entries and record. */
export async function putContent(store, channel, mediaKeys) {
  const entries = {};
  mediaKeys.forEach((key, at) => {
    entries[`/p${at}`] = { page_id: `p${at}`, body: 'sha256:00', metadata: {}, media: [key] };
  });
  const record = { schema: 'content-release/1', html_contract: 2, entries };
  const bytes = canonicalBytes(record);
  const id = `cr_${digestBytes(bytes).slice('sha256:'.length)}`;
  await store.putCreateOnly(`${prefixOf(channel)}content-releases/${id}.json`, bytes);
  return { id, entries, record };
}

/** A site release record, as a writer of this engine (field included) or an older one (no field) writes it. */
export function siteRelease({ parent, content, code, kind = 'content_publish', extra = {} }) {
  return {
    schema: 'site-release/1',
    site: SITE,
    content_release: content,
    code_release: code,
    html_contract: 2,
    parent,
    operation: { id: `op_${randomBytes(16).toString('hex')}`, kind, pages: [] },
    created_at: '2026-12-14T00:00:00.000Z',
    ...extra,
  };
}

export async function putSiteRelease(store, channel, id, record) {
  await store.putCreateOnly(`${prefixOf(channel)}site-releases/${id}.json`, canonicalBytes(record));
}

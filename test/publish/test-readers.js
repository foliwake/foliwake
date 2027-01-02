// Readers for delivery tests: a provider that knows sessions by a cookie, and releases put on other code by hand.
import { newSiteReleaseId } from '../../dist/publish/records.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { CLUB, GOLD } from './closed-pages.js';
import { readJson } from './helpers.js';

const AN_HOUR = 3_600_000;

/** A provider with a member and a gold member; `sessions` may be changed, `calls` has the address of each question. */
export function clubProvider() {
  const calls = [];
  const sessions = new Map([
    ['member-session', { rights: [CLUB] }],
    ['gold-session', { rights: [GOLD] }],
  ]);
  const read = async ({ url, headers }) => {
    calls.push(url);
    const id = /(?:^|; )sid=([\w-]+)/.exec(headers.cookie ?? '')?.[1];
    const session = sessions.get(id);
    if (!session) return { kind: 'session', state: 'guest', rights: [], validUntil: null };
    return { kind: 'session', state: 'signed-in', validUntil: Date.now() + AN_HOUR, ...session };
  };
  return { calls, sessions, read };
}

/** `channel` with the release it has, paired with `codeRelease`: what no operation of the publisher would write. */
export async function releaseOnCode(store, codeRelease, channel) {
  const prefix = channel === 'preview' ? 'preview/' : '';
  const refKey = `refs/${channel}.json`;
  const ref = await readJson(store, refKey);
  const release = await readJson(store, `${prefix}site-releases/${ref.site_release}.json`);
  const id = newSiteReleaseId();
  const next = { ...release, code_release: codeRelease, parent: ref.site_release };
  await store.putCreateOnly(`${prefix}site-releases/${id}.json`, canonicalBytes(next), 'application/json');
  const { token } = await store.get(refKey);
  const moved = { ...ref, generation: ref.generation + 1, site_release: id };
  await store.putIfMatch(refKey, canonicalBytes(moved), token, 'application/json');
}

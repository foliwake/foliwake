// The binding retention scan as it was before the retained channels were extracted (retained-channels.ts): kept
// verbatim, as plain JavaScript, as the oracle of the equivalence tests. It must not change: it is what the
// extraction is compared with. Its own RetentionIncomplete is a separate class, so tests compare errors by name.
import { bindingRoots } from '../../dist/bindings/retention.js';
import { ENTITY_OBJECTS } from '../../dist/collections/entity-objects.js';
import {
  LIVE_KEY,
  PREVIEW_KEY,
  PREVIEW_PREFIX,
  contentReleaseKey,
  siteReleaseKey,
} from '../../dist/publish/records.js';

export class RetentionIncomplete extends Error {}

async function json(store, key) {
  const object = await store.get(key);
  return object.status === 'ok' ? JSON.parse(object.body.toString('utf8')) : null;
}

async function required(store, key, why) {
  const record = await json(store, key);
  if (record === null) throw new RetentionIncomplete(`${key} (${why}) is not in the store`);
  return record;
}

async function entriesOf(store, siteRelease, prefix) {
  const key = contentReleaseKey(siteRelease.content_release, prefix);
  const cr = await required(store, key, 'the content release of a retained site release');
  return Object.values(cr.entries);
}

async function releaseChannel(store, id, prefix, why) {
  const sr = await required(store, siteReleaseKey(id, prefix), why);
  const entries = await entriesOf(store, sr, prefix);
  return { sr, channel: prefix === PREVIEW_PREFIX ? { entries, evidence: id } : { entries } };
}

async function liveChain(store) {
  const channels = [];
  const ref = await json(store, LIVE_KEY);
  const seen = new Set();
  for (let id = ref?.site_release ?? null; id !== null;) {
    if (seen.has(id)) throw new RetentionIncomplete(`the live history has a cycle at ${id}`);
    seen.add(id);
    const { sr, channel } = await releaseChannel(store, id, '', 'a release of the live history');
    channels.push(channel);
    id = sr.parent ?? null;
  }
  return channels;
}

const TARGET_WRITTEN = new Set(['prepared', 'commit_pending', 'commit_unknown']);

async function openTarget(store, intent) {
  const target = intent.target;
  const prefix = intent.channel === 'preview' ? PREVIEW_PREFIX : '';
  const evidence = prefix === PREVIEW_PREFIX ? { evidence: target.site_release } : {};
  if ((await json(store, siteReleaseKey(target.site_release, prefix))) !== null || TARGET_WRITTEN.has(intent.state)) {
    return [(await releaseChannel(store, target.site_release, prefix, 'the target of an open operation')).channel];
  }
  const written = await json(store, contentReleaseKey(target.content_release, prefix));
  if (written === null) return [];
  return [{ entries: Object.values(written.entries), ...evidence }];
}

async function openOperation(store, intent) {
  const channels = [{ entries: (intent.snapshot ?? []).map((item) => item.entry) }];
  if (intent.target?.site_release) channels.push(...(await openTarget(store, intent)));
  const reviewed = intent.migration?.preview ?? null;
  if (reviewed !== null) {
    channels.push((await releaseChannel(store, reviewed, PREVIEW_PREFIX, 'the preview a migration commits')).channel);
  }
  return channels;
}

export async function oracleBindingRoots(store, open) {
  const channels = await liveChain(store);
  const preview = await json(store, PREVIEW_KEY);
  if (typeof preview?.site_release === 'string') {
    channels.push((await releaseChannel(store, preview.site_release, PREVIEW_PREFIX, 'the current preview')).channel);
  }
  for (const intent of open) channels.push(...(await openOperation(store, intent)));
  return bindingRoots(store, channels, { entities: ENTITY_OBJECTS });
}

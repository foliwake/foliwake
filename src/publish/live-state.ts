// Reading the channels' references and the live state from the store, moved from index.ts: the current
// ref with its CAS token, live with the records it names, the chain of site releases, the preview base.
import type { IntentBase, PublishIntent } from './db.js';
import { readNamedContent, readRefRelease } from './eligibility-step.js';
import { PublishError } from './errors.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type Channel,
  type CodeReleaseRecord,
  type ContentReleaseRecord,
  type KeyPrefix,
  type SiteRefRecord,
  type SiteReleaseId,
  type SiteReleaseRecord,
  PREVIEW_PREFIX,
  codeReleaseKey,
  contentReleaseKey,
  refKey,
  siteReleaseKey,
  trustRecord,
} from './records.js';
import type { StoreToken } from '../store/types.js';

// The current ref of a channel with its CAS token.
export interface FoundRef {
  ref: SiteRefRecord;
  token: StoreToken;
}

// Live ref plus the records it names (all trusted, see TrustedRecords).
export interface LiveState extends FoundRef {
  srId: SiteReleaseId;
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
  cd: CodeReleaseRecord;
}

export function liveStateSteps(core: PublisherCore) {
  const { store, readRecord } = core;

  async function readRef(channel: Channel | null): Promise<FoundRef | null> {
    const result = await store.get(refKey(channel));
    if (result.status !== 'ok') return null;
    return { ref: trustRecord('site-ref', JSON.parse(result.body.toString('utf8'))), token: result.token };
  }

  const readLiveRef = () => readRef('live');
  const prefixOf = (intent: PublishIntent): KeyPrefix => (intent.channel === 'preview' ? PREVIEW_PREFIX : '');

  async function loadLive(): Promise<LiveState | null> {
    const live = await readLiveRef();
    if (!live) return null;
    // Each checked against what names it: the ref, then the site release; every writer builds on them.
    const sr = await readRefRelease(core, siteReleaseKey(live.ref.site_release), live.ref);
    const cr = await readNamedContent(core, contentReleaseKey(sr.content_release), sr.content_release);
    const cd = await readRecord('code-release', codeReleaseKey(sr.code_release));
    return { ...live, srId: live.ref.site_release, sr, cr, cd };
  }

  // Follows `parent` from `fromId` until `stopAt` (exclusive) or the root.
  async function walkChain(
    fromId: SiteReleaseId | null,
    stopAt: SiteReleaseId | null,
    prefix: KeyPrefix = '',
  ): Promise<{ visited: Array<{ id: SiteReleaseId; record: SiteReleaseRecord }>; reachedStop: boolean }> {
    const visited: Array<{ id: SiteReleaseId; record: SiteReleaseRecord }> = [];
    let id = fromId;
    while (id && id !== stopAt) {
      const record = await readRecord('site-release', siteReleaseKey(id, prefix));
      visited.push({ id, record });
      id = record.parent;
    }
    return { visited, reachedStop: stopAt === null ? true : id === stopAt };
  }

  async function requireLive(): Promise<LiveState> {
    const live = await loadLive();
    if (!live) throw new PublishError('PUBLISH_NOT_INITIALIZED', 'refs/live.json does not exist; run init first.');
    return live;
  }

  async function readPreviewBase(): Promise<IntentBase> {
    const current = await readRef('preview');
    return current
      ? { generation: current.ref.generation, site_release: current.ref.site_release, ref_token: current.token }
      : { generation: 0, site_release: null, ref_token: null };
  }

  return { readRef, readLiveRef, prefixOf, loadLive, walkChain, requireLive, readPreviewBase };
}

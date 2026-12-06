// What a site needs from someone, for the «Needs attention» block of Pages (it was Overview's), each with the
// screen that deals with it, the fix's label, and its tone: held up (amber) or failed (crimson).
// A paused source's old failures are left out: pausing it was the answer. Pure (no React):
// test/admin-ui/overview-attention.test.js runs it in node.
import type { CodeRolloutView, PreviewAttempt, ReleaseView, SiteView } from '../api/types';
import { siteHash } from '../routes';
import { NOTHING_SENT_REASON, waitingForPush } from './sources/cli-push';
import { plainReason } from './sources/source-status';

import { shortSha } from '@/lib/commit';

type ReleaseReady = Extract<ReleaseView, { available: true }>;
type RolloutReady = Extract<CodeRolloutView, { available: true }>;

export type AttentionKind =
  'unbound' | 'waiting-push' | 'stale-source' | 'preview-failed' | 'code-waits' | 'cache-pending';

export type AttentionItem = {
  kind: AttentionKind;
  text: string;
  href: string;
  /** The label of the one fix. */
  action: string;
  tone: 'held' | 'failed';
};

type Sources = SiteView['sources'];

const pausedIds = (sources: Sources): Set<string> => new Set(sources.filter((s) => !s.enabled).map((s) => s.id));

// Sources whose failures say nothing new: paused ones, and ones still waiting for their first push (their own item).
const quietIds = (sources: Sources): Set<string> =>
  new Set([...pausedIds(sources), ...waitingForPush(sources).map((s) => s.id)]);

// The sources a failed preview names: its problems' sources, or the source of a SOURCE_NOT_SYNCED refusal.
function blamedSources(attempt: PreviewAttempt): string[] {
  const named = (attempt.problems ?? []).map((p) => p.source).filter((s): s is string => s !== null);
  const notSynced = attempt.code === 'SOURCE_NOT_SYNCED' ? /source "([^"]+)"/.exec(attempt.message)?.[1] : undefined;
  return notSynced ? [...named, notSynced] : named;
}

/** A failed or cancelled preview that still matters: not one caused only by paused or never-pushed sources. */
function failedPreview(attempt: PreviewAttempt | null, sources: Sources): PreviewAttempt | null {
  if (!attempt || (attempt.outcome !== 'failed' && attempt.outcome !== 'cancelled')) return null;
  const blamed = blamedSources(attempt);
  const quiet = quietIds(sources);
  return blamed.length > 0 && blamed.every((id) => quiet.has(id)) ? null : attempt;
}

/** One item per source still waiting for its first push: how its pages arrive, not why an update failed. */
function waitingItems(site: SiteView): AttentionItem[] {
  return waitingForPush(site.sources).map((source) => ({
    kind: 'waiting-push' as const,
    text: `${source.displayName}: ${NOTHING_SENT_REASON}`,
    href: siteHash(site.id, 'sources', source.id),
    action: 'Open the source',
    tone: 'held' as const,
  }));
}

/** The failure in plain words: its first problem for authors, else the engine's message without its codes. */
const attemptText = (attempt: PreviewAttempt): string => attempt.problems?.[0]?.message ?? plainReason(attempt.message);

export function attentionItems(site: SiteView, view: ReleaseReady | null, code: RolloutReady | null): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (site.binding.status === 'unbound') {
    const href = siteHash(site.id, 'pages');
    items.push({
      kind: 'unbound',
      text: 'This site has no publication storage yet.',
      href,
      action: 'Show how',
      tone: 'failed',
    });
  }
  items.push(...waitingItems(site));
  const quiet = quietIds(site.sources);
  for (const source of site.sources.filter((s) => s.stale && !quiet.has(s.id))) {
    const text = `The latest update of “${source.displayName}” failed.`;
    const href = siteHash(site.id, 'sources', source.id);
    items.push({ kind: 'stale-source', text, href, action: 'Open the source', tone: 'held' });
  }
  const attempt = failedPreview(view?.lastAttempt ?? null, site.sources);
  if (attempt) {
    const text = `The last preview update failed: ${attemptText(attempt)}`;
    items.push({ kind: 'preview-failed', text, href: siteHash(site.id, 'pages'), action: 'Show why', tone: 'failed' });
  }
  if (code?.pending) {
    const commit = shortSha(code.pending.sourceRevision) ?? 'unknown commit';
    const text = `New code (${commit}) waits for its release.`;
    items.push({ kind: 'code-waits', text, href: siteHash(site.id, 'code'), action: 'Open Code', tone: 'held' });
  }
  if (view?.live?.delivery?.state === 'pending') {
    const href = siteHash(site.id, 'pages');
    items.push({
      kind: 'cache-pending',
      text: 'A cache update of live is still pending.',
      href,
      action: 'Show',
      tone: 'held',
    });
  }
  return items;
}

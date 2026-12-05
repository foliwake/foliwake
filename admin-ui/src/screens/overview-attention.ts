// What a site needs from someone, for Overview's «Needs attention», each with the screen that deals with it.
// A paused source's old failures are left out: pausing it was the answer. Pure (no React):
// test/admin-ui/overview-attention.test.js runs it in node.
import type { CodeRolloutView, PreviewAttempt, ReleaseView, SiteView } from '../api/types';
import { siteHash } from '../routes';
import { NOTHING_SENT_REASON, waitingForPush } from './sources/cli-push';
import { plainReason } from './sources/source-status';

import { shortSha } from '@/lib/commit';

type ReleaseReady = Extract<ReleaseView, { available: true }>;
type RolloutReady = Extract<CodeRolloutView, { available: true }>;

export type AttentionItem = { text: string; href: string };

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
    text: `${source.displayName}: ${NOTHING_SENT_REASON}`,
    href: siteHash(site.id, 'sources', source.id),
  }));
}

/** The failure in plain words: its first problem for authors, else the engine's message without its codes. */
const attemptText = (attempt: PreviewAttempt): string => attempt.problems?.[0]?.message ?? plainReason(attempt.message);

export function attentionItems(site: SiteView, view: ReleaseReady | null, code: RolloutReady | null): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (site.binding.status === 'unbound') {
    items.push({ text: 'This site has no publication storage yet.', href: siteHash(site.id, 'pages') });
  }
  items.push(...waitingItems(site));
  const quiet = quietIds(site.sources);
  for (const source of site.sources.filter((s) => s.stale && !quiet.has(s.id))) {
    const text = `The latest update of “${source.displayName}” failed.`;
    items.push({ text, href: siteHash(site.id, 'sources', source.id) });
  }
  const attempt = failedPreview(view?.lastAttempt ?? null, site.sources);
  if (attempt) {
    items.push({ text: `The last preview update failed: ${attemptText(attempt)}`, href: siteHash(site.id, 'pages') });
  }
  if (code?.pending) {
    const commit = shortSha(code.pending.sourceRevision) ?? 'unknown commit';
    items.push({ text: `New code (${commit}) waits for its release.`, href: siteHash(site.id, 'frontend') });
  }
  if (view?.live?.delivery?.state === 'pending') {
    items.push({ text: 'A cache update of live is still pending.', href: siteHash(site.id, 'pages') });
  }
  return items;
}

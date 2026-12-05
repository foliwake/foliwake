// The result banner's words of a finished «Update preview» (moved out of path-state.ts). Pure: tested in
// test/admin-ui/path-state.test.js.
import type { Job, PreviewChanges } from '../../api/types';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const AGAINST: Record<NonNullable<PreviewChanges['against']>, string> = {
  preview: 'Compared with the previous preview.',
  live: 'Compared with live: there was no preview before.',
  nothing: 'The first preview of this site.',
};

function elapsedText(job: Pick<Job, 'startedAt' | 'finishedAt'>): string {
  const seconds = Math.max(0, Math.round((Date.parse(job.finishedAt ?? '') - Date.parse(job.startedAt)) / 1000));
  if (!Number.isFinite(seconds)) return 'a moment';
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/**
 * The result banner of a finished «Update preview»: the pages it changed against what the site showed before
 * (the previous preview, else live; server `against`), or, from an older server, what its syncs fetched.
 * `basis` says what was compared; `mismatch` why files the check counted turned out not to change any page.
 */
export function resultSummary(
  job: Pick<Job, 'state' | 'result' | 'startedAt' | 'finishedAt'>,
  expected: number | null,
): { title: string; noop: boolean; mismatch: string | null; basis: string | null } | null {
  const changes = job.result?.changes;
  if (job.state !== 'succeeded' || !changes) return null;
  const basis = changes.against ? AGAINST[changes.against] : null;
  const taken = changes.changed.length + changes.added.length + changes.removed.length + changes.deferred.length;
  if (taken === 0) {
    const looked = expected !== null && expected > 0;
    const mismatch = looked
      ? `${plural(expected, 'file')} looked changed; their contents turned out to be the same as in the preview.`
      : null;
    return { title: 'The preview was already up to date', noop: true, mismatch, basis };
  }
  const parts = [
    `${changes.changed.length} changed`,
    `${changes.added.length} added`,
    `${changes.removed.length} removed`,
  ];
  if (changes.deferred.length) parts.push(`${changes.deferred.length} deferred`);
  return { title: `Preview updated in ${elapsedText(job)}: ${parts.join(' · ')}`, noop: false, mismatch: null, basis };
}

import { createHash } from 'node:crypto';
import type { RedirectSource } from '@foliwake/release-formats/site-config';
import type { Problem } from '../redirects/rows.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { IntentFacts } from './intent-facts.js';
import type { SiteReleaseRecord } from './records.js';
import { reportFallback, onlyRedirects } from './redirect-activation.js';

export type Omission = Pick<Problem, 'at' | 'code'>;

// Keep the evidence with the preview, including after operation cleanup. Never keep rejected cell values.
export interface OmissionGroup {
  table: RedirectSource;
  code: string;
  rows: number[];
}

export function grouped(omissions: Omission[]) {
  const groups = new Map<string, OmissionGroup>();
  for (const { at, code } of omissions) {
    const table = { source: at.source, path: at.path, tab: at.tab };
    const key = JSON.stringify([table, code]);
    const group = groups.get(key) ?? { table, code, rows: [] };
    group.rows.push(at.row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function recordedOmissions(intent: IntentFacts): Omission[] {
  const report = intent.redirect_report;
  if (!report?.omitted) return [];
  if (intent.redirect_omissions) {
    return intent.redirect_omissions.flatMap(({ table, code, rows }) =>
      rows.map((row) => ({ code, at: { ...table, row } })),
    );
  }
  // An older preview can prove only the omissions in its examples.
  return report.examples.filter(
    ({ code }) => code === 'REDIRECT_SOURCE_OCCUPIED' || code === 'REDIRECT_TARGET_MISSING',
  );
}

export function retainOmissions(intent: PublishIntent, old: IntentFacts | null, extra: Problem[]) {
  const prior = old ? recordedOmissions(old) : [];
  intent.redirect_omissions = grouped([...prior, ...extra]);
  if (intent.redirect_report) {
    const omitted = (old?.redirect_report?.omitted ?? 0) + extra.length;
    intent.redirect_report = { ...intent.redirect_report, omitted };
  }
}

export function reviewedBase(reviewed: IntentFacts | null, sr: SiteReleaseRecord, live: SiteReleaseRecord) {
  const report = reviewed?.redirect_report;
  if (!reviewed || !report?.accepted || sr.code_release !== live.code_release || (!sr.redirects && report.rows !== 0)) {
    throw new PublishError('PUBLISH_BAD_REQUEST', 'Preview a valid redirect table on the current code first.');
  }
  const base = reviewed.redirect_base;
  const current = live.redirects?.digest ?? null;
  if (base === undefined || (current !== base && current !== (sr.redirects?.digest ?? null))) {
    throw new PublishError('PUBLISH_CONFLICT', 'Live redirects changed since review. Preview the table again.');
  }
  return { base, report, evidence: reviewed };
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

interface Choice {
  site: string;
  live: string;
  preview: string;
  pages: string[];
  unpublish: boolean;
}

export function reviewKey(choice: Choice, sr: SiteReleaseRecord, reviewed: IntentFacts) {
  const { site, live, preview, pages, unpublish } = choice;
  const omitted = recordedOmissions(reviewed);
  if (omitted.length !== reviewed.redirect_report?.omitted) {
    throw new PublishError('PUBLISH_BAD_REQUEST', 'Preview the table again to record all omitted rows.');
  }
  return hash([site, live, preview, [...new Set(pages)].sort(), unpublish, sr.redirects?.digest, grouped(omitted)]);
}

export function confirmation(key: string, extra: Omission[]) {
  return hash([key, grouped(extra)]);
}

// Check the actual composed release. A boolean from an older client covers only omissions in its preview.
export function confirmed(intent: PublishIntent, extra: Problem[]) {
  const selected = intent.redirect_selection;
  if (!selected) return true;
  const proof = selected.proof;
  const matches = proof ? confirmation(proof.key, extra) === proof.token : !extra.length;
  if (matches && (!extra.length || selected.acceptOmissions)) return true;
  const message = 'Review the omitted redirect rows for these pages and confirm again.';
  if (onlyRedirects(intent)) throw new PublishError('PUBLISH_BAD_REQUEST', message);
  delete intent.redirect_selection;
  reportFallback(intent, 'Kept live redirects. ' + message);
  return false;
}

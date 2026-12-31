import { createHash } from 'node:crypto';
import type { RedirectSource } from '@foliwake/release-formats/site-config';
import type { Problem } from '../redirects/rows.js';
import type { PublisherDatabase, PublishIntent } from './db.js';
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

function grouped(omissions: Omission[]) {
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

type EvidenceReader = Pick<PublisherDatabase, 'getMeta'>;

function evidenceKey(digest: string) {
  return 'redirect-omissions:' + digest;
}

function groupsOf(db: EvidenceReader, intent: IntentFacts): OmissionGroup[] | undefined {
  const digest = intent.redirect_omissions_digest;
  if (!digest) return intent.redirect_omissions;
  const bytes = db.getMeta(evidenceKey(digest));
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== digest) return [];
  return JSON.parse(bytes) as OmissionGroup[];
}

export function recordedOmissions(db: EvidenceReader, intent: IntentFacts): Omission[] {
  const report = intent.redirect_report;
  if (!report?.omitted) return [];
  const groups = groupsOf(db, intent);
  if (groups) {
    return groups.flatMap(({ table, code, rows }) => rows.map((row) => ({ code, at: { ...table, row } })));
  }
  // An older preview can prove only the omissions in its examples.
  return report.examples.filter(
    ({ code }) => code === 'REDIRECT_SOURCE_OCCUPIED' || code === 'REDIRECT_TARGET_MISSING',
  );
}

// Identical published rules can have different omissions. Name the evidence by its own contents.
export function retainOmissions(
  db: PublisherDatabase,
  intent: PublishIntent,
  old: IntentFacts | null,
  extra: Problem[],
) {
  const omitted = (old?.redirect_report?.omitted ?? 0) + extra.length;
  if (intent.redirect_report) intent.redirect_report = { ...intent.redirect_report, omitted };
  if (!omitted) return;
  if (!extra.length && old?.redirect_omissions_digest) {
    intent.redirect_omissions_digest = old.redirect_omissions_digest;
    return;
  }
  const prior = old ? recordedOmissions(db, old) : [];
  const bytes = JSON.stringify(grouped([...prior, ...extra]));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const key = evidenceKey(digest);
  if (db.getMeta(key) !== bytes) db.setMeta(key, bytes);
  intent.redirect_omissions_digest = digest;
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

export function reviewKey(choice: Choice, sr: SiteReleaseRecord, reviewed: IntentFacts, omitted: Omission[]) {
  const { site, live, preview, pages, unpublish } = choice;
  if (omitted.length !== reviewed.redirect_report?.omitted) {
    throw new PublishError('PUBLISH_BAD_REQUEST', 'Preview the table again to record all omitted rows.');
  }
  const inputs = [site, live, preview, [...new Set(pages)].sort(), unpublish, sr.redirects?.digest, grouped(omitted)];
  if (unpublish && reviewed.redirect_occupied_digest) inputs.push(reviewed.redirect_occupied_digest);
  return hash(inputs);
}

export function confirmation(key: string, extra: Omission[], restored?: string) {
  return restored ? hash([key, grouped(extra), restored]) : hash([key, grouped(extra)]);
}

// Check the actual composed release. A boolean from an older client covers only omissions in its preview.
export function confirmed(intent: PublishIntent, extra: Problem[], restored?: string) {
  const selected = intent.redirect_selection;
  if (!selected) return true;
  const proof = selected.proof;
  const matches = proof ? confirmation(proof.key, extra, restored) === proof.token : !extra.length;
  const pending = selected.occupied && (restored || proof || selected.occupied.changed);
  const needsConsent = pending ? intent.redirect_report?.omitted : extra.length;
  if (matches && (!needsConsent || selected.acceptOmissions)) return true;
  const message = 'Review the omitted redirect rows for these pages and confirm again.';
  if (onlyRedirects(intent)) throw new PublishError('PUBLISH_BAD_REQUEST', message);
  delete intent.redirect_selection;
  reportFallback(intent, 'Kept live redirects. ' + message);
  return false;
}

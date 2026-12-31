import { createHash } from 'node:crypto';
import { exactRule, otherSlash, parts } from '@foliwake/release-formats/redirects';
import { compileRedirects, pageDestination, type PagePaths, type RedirectReview } from '../redirects/compile.js';
import { buildRedirectObject } from '../redirects/object.js';
import type { LocatedRule, Position } from '../redirects/rows.js';
import type { PublisherDatabase, PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { IntentFacts } from './intent-facts.js';
import type { ContentReleaseRecord } from './records.js';
import type { Omission } from './redirect-review.js';

type Entries = ContentReleaseRecord['entries'];
type Reader = Pick<PublisherDatabase, 'getMeta'>;
type Waiting = { page: string; rule: LocatedRule };

function fingerprint(bytes: string) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function occupiedRows(db: Reader, digest?: string): Waiting[] {
  if (!digest) return [];
  const bytes = db.getMeta('redirect-occupied:' + digest);
  if (!bytes || fingerprint(bytes) !== digest) {
    throw new PublishError('PUBLISH_REDIRECTS_INVALID', 'Preview the table again to restore its occupied rows.');
  }
  return JSON.parse(bytes);
}

// Pin the spelling that won in preview. A row already missing its target cannot become a replacement.
function candidate(rule: LocatedRule, paths: PagePaths, active: Map<string, LocatedRule>) {
  const normalized = pageDestination(rule, paths);
  if (!normalized.destination) return normalized;
  const { path, query, fragment } = parts(normalized.destination);
  if (paths.fragments?.has(path)) return;
  if (paths.pages.has(path)) return normalized;
  const next = exactRule(active, path);
  if (next) return { ...normalized, destination: next.source + query + fragment };
}

// Keep only validated candidates in private state. A selected preview can displace more active rows.
export function retainOccupied(
  db: PublisherDatabase,
  intent: PublishIntent,
  previous: IntentFacts | null,
  rows: LocatedRule[],
  entries: Entries,
  paths: PagePaths,
  review: RedirectReview,
) {
  const prior = previous?.redirect_occupied_digest;
  if (prior) intent.redirect_occupied_digest = prior;
  if (!review.omitted.some((item) => item.code === 'REDIRECT_SOURCE_OCCUPIED')) return;
  const active = new Map(review.rules.map((rule) => [rule.source, rule]));
  const sources = new Set(rows.map((rule) => rule.source));
  const extra: Waiting[] = [];
  for (const row of rows) {
    const page = entries[row.source]?.page_id;
    if (!page || paths.fragments?.has(row.source)) continue;
    const rule = candidate(row, paths, active);
    if (!rule) continue;
    const sibling = otherSlash(row.source);
    const exact = sibling !== row.source && sources.has(sibling);
    extra.push({ page, rule: exact ? { ...rule, exactOnly: true } : rule });
  }
  if (!extra.length) return;
  const bytes = JSON.stringify([...occupiedRows(db, prior), ...extra]);
  const digest = fingerprint(bytes);
  const key = 'redirect-occupied:' + digest;
  if (db.getMeta(key) !== bytes) db.setMeta(key, bytes);
  intent.redirect_occupied_digest = digest;
}

function location(at: Position) {
  return JSON.stringify([at.source, at.path, at.tab, at.row]);
}

// Only this operation removing the same live owner frees the address. A gap in preview is insufficient.
export function restoreTable(
  active: Iterable<LocatedRule>,
  waiting: Waiting[],
  live: Entries,
  pages: string[],
  paths: PagePaths,
  suppressed?: ReadonlySet<string>,
) {
  if (!waiting.length) return;
  const removed = new Set(pages);
  const rows: LocatedRule[] = [];
  for (const { page, rule } of waiting) {
    if (!removed.has(page) || live[rule.source]?.page_id !== page) continue;
    if (paths.pages.has(rule.source) || paths.fragments?.has(rule.source)) continue;
    rows.push(rule);
  }
  if (!rows.length) return;
  const restored = new Set(rows.map((rule) => location(rule.at)));
  const remains = (item: Omission) => item.code !== 'REDIRECT_SOURCE_OCCUPIED' || !restored.has(location(item.at));
  const review = compileRedirects({ rows: [...active, ...rows], errors: [], suppressed }, paths, 'stored');
  const build = buildRedirectObject(review);
  return { review, build, remains, count: rows.length };
}

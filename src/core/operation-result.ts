// What a finished long operation answers (spec «Результат preview и publish»), until the
// operations table holds it. The output schema is the privacy boundary.
//
// What the fields can hold: IDs, states, numbers and codes are written by the engine; messages,
// diagnostics, warnings and the source revision are free text, scrubbed here.
import { z } from 'zod';

import type { Diagnostic } from '../content/diagnostics.js';
import type { CacheRefresh } from '../operations/content-operation.js';
import type { PublishResult } from '../publish/index.js';
import { redirectReportSchema, safeReport } from './redirect-report.js';
import { CoreFailure } from './errors.js';
import { messageScrub } from './message-scrub.js';
import type { Operation } from './operations/schemas.js';
import type { Scrub } from './scrub.js';

const diagnostic = z.object({
  code: z.string(),
  severity: z.enum(['error', 'warning']),
  file: z.string(),
  line: z.number(),
  column: z.number(),
  message: z.string(),
  fix: z.string().nullable(),
});

/** The yes to a wider sitemap: the `accept` of the question. */
export const acceptWiderSitemap = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** The pages a rollback would put into the sitemap though live does not show them there: how many, and the first. */
export const widerSitemapSchema = z.object({
  count: z.number(),
  examples: z.array(z.string()),
  accept: acceptWiderSitemap,
});

const sitemapReport = z.object({
  target: z.string(),
  urls: z.number(),
  /** Why there is none, as a code and in words; null: there is one. */
  none: z.enum(['no-address', 'closed', 'no-pages', 'off']).nullable(),
  why: z.string().nullable(),
  /** A preview: how many addresses would come and go if exactly this went live. */
  changes: z.object({ added: z.number(), removed: z.number() }).optional(),
});

export const operationResultSchema = z.object({
  /** The sitemap of what went live, or of a preview if it did; absent: the site code asks for none. */
  sitemap: sitemapReport.optional(),
  /** A rollback refused with `SITEMAP_WIDER`: what to agree to with `acceptWiderSitemap`. */
  widerSitemap: widerSitemapSchema.optional(),
  accepted: z.object({ pages: z.boolean(), redirects: z.boolean() }).optional(),
  redirects: redirectReportSchema.optional(),
  operationId: z.string(),
  /** The engine's state: `done`, `committed` (delivery pending), `noop`, `failed`, `conflict`, `superseded`, … */
  state: z.string(),
  code: z.string().nullable(),
  message: z.string().nullable(),
  siteRelease: z.string().nullable(),
  generation: z.number().nullable(),
  codeRelease: z.string().nullable(),
  sourceRevision: z.string().nullable(),
  /** The live release before this one, for going back. */
  previousSiteRelease: z.string().nullable(),
  diagnostics: z.array(diagnostic),
  warnings: z.array(z.string()),
  /** The cache refresh of a live commit; null when nothing went live. */
  delivery: z.object({ state: z.enum(['done', 'pending', 'not_required']), reason: z.string().nullable() }).nullable(),
});

export type OperationResult = z.output<typeof operationResultSchema>;

const LIVE_COMMITS: ReadonlySet<string> = new Set(['committed', 'invalidation_pending', 'done']);

// A page's file relative to the content it was read from; anything that climbs out is hidden.
function safeDiagnostic(item: Diagnostic, scrub: Scrub) {
  const scrubMessage = messageScrub(scrub);
  const file = scrub(item.file);
  return {
    code: item.code,
    severity: item.severity,
    file: file.includes('..') ? '<path>' : file,
    line: item.line,
    column: item.column,
    message: scrubMessage(item.message),
    fix: item.fix == null ? null : scrubMessage(item.fix),
  };
}

function deliveryOf(result: PublishResult, live: boolean, refresh: CacheRefresh | null): OperationResult['delivery'] {
  if (!live || !LIVE_COMMITS.has(result.state)) return null;
  if (result.invalidation === 'not_required') return { state: 'not_required', reason: null };
  if (refresh) return { state: refresh.state, reason: refresh.reason };
  return { state: result.state === 'done' ? 'done' : 'pending', reason: null };
}

/** What the engine found in files, whether it refused them or only warns: a client shows both by file and line. */
const foundIn = ({ diagnostics = [], warnings = [] }: PublishResult): Diagnostic[] => [...diagnostics, ...warnings];

/** `live`: whether this operation commits to live (and so owes a cache refresh). */
export function operationResult(result: PublishResult, { scrub, live, warnings = [], refresh = null }: { scrub: Scrub; live: boolean; warnings?: readonly string[]; refresh?: CacheRefresh | null }): OperationResult {
  const scrubMessage = messageScrub(scrub);
  const blockMessages = (result.blockWarnings ?? []).map((warning) => warning.message);
  const redirectMessages = result.redirects?.message ? [result.redirects.message] : [];
  return {
    ...(result.accepted ? { accepted: result.accepted } : {}),
    ...(result.redirects ? { redirects: safeReport(result.redirects, scrub) } : {}),
    ...(result.sitemap ? { sitemap: result.sitemap } : {}),
    ...(result.widerSitemap ? { widerSitemap: result.widerSitemap } : {}),
    operationId: result.operationId,
    state: result.state,
    code: result.code ?? null,
    message: result.message == null ? null : scrubMessage(result.message),
    siteRelease: result.siteRelease ?? null,
    generation: result.generation ?? null,
    codeRelease: result.codeRelease ?? null,
    sourceRevision: result.sourceRevision == null ? null : scrub(result.sourceRevision),
    previousSiteRelease: result.previousSiteRelease ?? null,
    diagnostics: foundIn(result).map((item) => safeDiagnostic(item, scrub)),
    warnings: [...warnings, ...blockMessages, ...redirectMessages].map(scrubMessage),
    delivery: deliveryOf(result, live, refresh),
  };
}

/**
 * A long operation's answer as the operation result: the result its work stored, with the cache
 * refresh as the operation has it now (the executor goes on refreshing after the commit). An
 * operation that stopped before the engine answered throws its error.
 */
export function finishedResult(operation: Operation): OperationResult {
  const stored = operationResultSchema.safeParse(operation.result);
  if (!stored.success) throw new CoreFailure(operation.error ?? { code: 'INTERNAL', category: 'internal', retryable: false, message: `The operation is ${operation.state} without a result.` });
  const delivery = operation.delivery;
  const now = delivery && (delivery.state === 'done' || delivery.state === 'pending' || delivery.state === 'not_required') ? { state: delivery.state, reason: delivery.reason ?? null } : stored.data.delivery;
  return { ...stored.data, delivery: now };
}

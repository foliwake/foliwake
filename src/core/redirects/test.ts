import { z } from 'zod';
import { matchingRule, parts, redirectLocation, requestRedirectPath } from '@foliwake/release-formats/redirects';
import { PublishError } from '../../publish/errors.js';
import { PREVIEW_PREFIX } from '../../publish/records.js';
import { readReleaseRedirects } from '../../redirects/object.js';
import { siteReleaseId } from '../release-ids.js';
import { fieldScrubberFor } from '../scrub.js';
import { type CoreContext, procedure } from '../trpc.js';
import { channel, type Input, pinned } from './read.js';
import { inspectRules } from './coverage.js';
import { visibility } from './access.js';
import { matchOf, matchSchema } from './rows.js';

const address = z.string().startsWith('/').max(8192);
const answer = z.object({
  release: siteReleaseId,
  reason: z.enum(['page', 'redirect', 'gone', 'absent']),
  source: z.string().nullable(),
  match: matchSchema.optional(),
  destination: z.string().nullable(),
  status: z.number(),
});

const batchAnswer = answer.extend({ reason: answer.shape.reason.or(z.literal('unavailable')) });

const batch = channel
  .extend({ addresses: z.array(address).min(1).max(1000) })
  .refine((input) => Buffer.byteLength(JSON.stringify(input)) <= 1_000_000);

async function resolver(ctx: CoreContext, input: Input) {
  return lookup(await pinned(ctx, input), input.channel);
}

export function lookup(reads: Awaited<ReturnType<typeof pinned>>, channel: Input['channel']) {
  const { store, site, release, pages, fragments, facts } = reads;
  const access = visibility([facts]);
  const { open, visible, pause } = access;
  let summaries: ReturnType<typeof inspectRules> | undefined;
  const base = { release: release.id, source: null, destination: null };
  const absent = { ...base, reason: 'absent' as const, status: 404 };
  const prefix = channel === 'preview' ? PREVIEW_PREFIX : '';
  const scrub = fieldScrubberFor(site.privateValues);
  // Even in a mixed batch, hits never depend on an intact redirect object.
  let table: ReturnType<typeof readReleaseRedirects> | undefined;
  async function resolve(value: string): Promise<z.output<typeof answer>> {
    const raw = parts(value).path;
    const normalized = requestRedirectPath(raw);
    if (!normalized) return absent;
    const paths = [raw, normalized, normalized.replace(/\/$/, '') || '/'];
    for (const path of paths) {
      if (!(await open(path))) return absent;
    }
    if (pages.has(raw)) return fragments.has(raw) ? absent : { ...base, reason: 'page', status: 200 };
    table ??= readReleaseRedirects(store, prefix, release.sr);
    const object = await table;
    const rule = object && matchingRule(object.rules, normalized);
    if (!rule || !(await visible(rule))) return absent;
    const target = rule.destination && parts(rule.destination).path;
    if (target && (!pages.has(target) || fragments.has(target))) return absent;
    if (rule.pattern) {
      summaries ??= inspectRules(object.rules, release.cr.entries, facts, access, scrub);
    }
    const coverage = rule.pattern && (await summaries)?.get(rule.pattern)?.coverage;
    const match = matchOf(coverage ? { ...rule, coverage } : rule, scrub);
    const matched = { ...base, match, source: match.source };
    if (!rule.destination) return { ...matched, reason: 'gone', status: 410 };
    const destination = scrub(redirectLocation(rule.destination, value));
    return { ...matched, reason: 'redirect', destination, status: rule.status };
  }
  return { resolve, pause, release: release.id };
}

export const test = procedure
  .input(channel.extend({ address }))
  .output(answer)
  .query(async ({ ctx, input }) => {
    const { resolve } = await resolver(ctx, input);
    return resolve(input.address);
  });

// POST keeps the list out of URLs. This is a direct read, never an operation or a trace.
export const testBatch = procedure
  .input(batch)
  .output(z.object({ release: siteReleaseId, answers: z.array(batchAnswer) }))
  .mutation(async ({ ctx, input }) => {
    const { resolve, pause, release } = await resolver(ctx, input);
    async function one(value: string): Promise<z.output<typeof batchAnswer>> {
      try {
        return await resolve(value);
      } catch (error) {
        if (!(error instanceof PublishError)) throw error;
        if (error.code !== 'PUBLISH_REDIRECTS_INVALID' && error.code !== 'PUBLISH_REDIRECTS_UNSUPPORTED') throw error;
        return { release, reason: 'unavailable', status: 503, source: null, destination: null };
      }
    }
    const answers = [];
    for (const value of input.addresses) {
      await pause();
      answers.push(await one(value));
    }
    return { release, answers };
  });

import { z } from 'zod';
import { isOpenPath } from '@foliwake/release-formats/access';
import { matchingRule, parts, redirectLocation, requestRedirectPath } from '@foliwake/release-formats/redirects';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { siteReading } from '../collections/reading.js';
import { readChannelRef, readChannelRelease } from '../operations/preview-changes.js';
import { readCodeFacts } from '../operations/release-diff/code-facts.js';
import { readSourceInputs } from '../operations/source-inputs.js';
import { readCodeSiteConfig } from '../publish/code-artifact.js';
import { PREVIEW_PREFIX } from '../publish/records.js';
import { redirectReport } from '../publish/redirect-steps.js';
import { compileRedirects } from '../redirects/compile.js';
import { buildRedirectObject, readReleaseRedirects } from '../redirects/object.js';
import { readRedirects } from '../redirects/read.js';
import { openStore } from '../store/index.js';
import { refusal } from './errors.js';
import { requireSiteAccess } from './grants.js';
import { redirectReportSchema, safeReport } from './redirect-report.js';
import { siteId, siteReleaseId } from './release-ids.js';
import { fieldScrubberFor, scrubberFor } from './scrub.js';
import { credentialedSite } from './sites/settings.js';
import { type CoreContext, procedure, router } from './trpc.js';

const channel = z.strictObject({ site: siteId, channel: z.enum(['preview', 'live']) });
type Input = z.output<typeof channel>;

async function pinned(ctx: CoreContext, input: Input) {
  const site = await requireSiteAccess(ctx, input.site, 'preview');
  const config = await credentialedSite(ctx.runtime, site.id);
  const store = openStore(config.store);
  const ref = await readChannelRef(store, input.channel);
  if (!ref) throw refusal('REDIRECTS_NO_RELEASE', 'not_found', 'There is no release on this channel.');
  const release = await readChannelRelease(store, input.channel, ref.site_release);
  const facts = await readCodeFacts(store, release.sr.code_release);
  const fragments = fragmentPaths(facts.chrome, release.cr.entries);
  const pages = new Set(Object.keys(release.cr.entries));
  return { config, store, site, release, facts, pages, fragments };
}

/** Check the currently selected inputs against a channel's code and pages, without preparing a release. */
async function check(ctx: CoreContext, input: Input) {
  const { config, store, site, release, pages, fragments } = await pinned(ctx, input);
  const { redirects = [] } = await readCodeSiteConfig(store, release.sr.code_release);
  const source = await readRedirects(redirects, siteReading(config), await readSourceInputs(config));
  const review = compileRedirects(source, { pages, fragments });
  if (redirects.length) buildRedirectObject(review);
  const report = safeReport(redirectReport(review), scrubberFor(site.privateValues));
  return { release: release.id, configured: redirects.length > 0, ...report };
}

const answer = z.object({
  release: siteReleaseId,
  reason: z.enum(['page', 'redirect', 'gone', 'absent']),
  source: z.string().nullable(),
  destination: z.string().nullable(),
  status: z.number(),
});

/** Resolve a stored rule. This query has no service token and cannot see dynamic listener restrictions. */
async function testAddress(ctx: CoreContext, input: Input & { address: string }): Promise<z.output<typeof answer>> {
  const { store, site, release, pages, fragments, facts } = await pinned(ctx, input);
  const base = { release: release.id, source: null, destination: null };
  const absent = { ...base, reason: 'absent' as const, status: 404 };
  const raw = parts(input.address).path;
  const normalized = requestRedirectPath(raw);
  if (!normalized) return absent;
  const open = (path: string) => !facts.access || isOpenPath(facts.access.config, path);
  if (![raw, normalized, normalized.replace(/\/$/, '') || '/'].every(open)) return absent;
  if (pages.has(raw)) return fragments.has(raw) ? absent : { ...base, reason: 'page', status: 200 };
  const prefix = input.channel === 'preview' ? PREVIEW_PREFIX : '';
  const object = await readReleaseRedirects(store, prefix, release.sr);
  const rule = object && matchingRule(object.rules, normalized);
  if (!rule || !open(rule.source)) return absent;
  const scrub = fieldScrubberFor(site.privateValues);
  const source = scrub(rule.source);
  if (!rule.destination) return { ...base, reason: 'gone', source, status: 410 };
  const target = parts(rule.destination).path;
  if (!open(target) || !pages.has(target) || fragments.has(target)) return absent;
  const destination = scrub(redirectLocation(rule.destination, input.address));
  return { ...base, reason: 'redirect', source, destination, status: rule.status };
}

export const redirectsRouter = router({
  check: procedure
    .input(channel)
    .output(redirectReportSchema.extend({ release: siteReleaseId, configured: z.boolean() }))
    .query(({ ctx, input }) => check(ctx, input)),
  test: procedure
    .input(channel.extend({ address: z.string().startsWith('/').max(8192) }))
    .output(answer)
    .query(({ ctx, input }) => testAddress(ctx, input)),
});

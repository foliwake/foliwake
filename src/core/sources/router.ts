import { findSource, isWorkingFolder } from '../../sources/snapshots.js';
import { refuseDisabled } from './disabled.js';
import { refusal } from '../errors.js';
import { requireGrant, requireSiteAccess } from '../grants.js';
import { executorOf } from '../operations/executor-of.js';
import { procedure, router } from '../trpc.js';
import { adoptPages, adoptPagesInput, adoptPagesSchema } from './adopt-pages.js';
import { listPlugins, listSources } from './read-sources.js';
import { checkMappings, mappingsCheckInput, mappingsCheckSchema } from './mappings-check.js';
import { pluginListSchema, sourceListInput, sourceListSchema } from './schemas.js';
import { pendingEdits, pendingInput, pendingSchema } from './pending.js';
import { pushPages } from './push.js';
import { replacePage, replacePageInput, replacePageSchema } from './replace-page.js';
import { pushInput } from './push-schema.js';
import { probeSource } from './probe.js';
import { addSource } from './add.js';
import { addInput, addSchema } from './add-schema.js';
import { setSourceEnabled } from './enabled.js';
import { enabledInput, enabledSchema } from './enabled-schema.js';
import { planRemoveSource, removeSource } from './remove.js';
import { removeInput, removePlanInput, removeSchema } from './remove-schema.js';
import { probeCoalescer } from './probe-coalesce.js';
import { type ProbeAnswer, probeInput, probeSchema } from './probe-schema.js';
import { syncInput, syncOperationSchema } from './sync-schema.js';
import { checkSyncScope } from './sync-scope.js';

/** A probe answer worth reusing for a moment: the entry was fine and the upstream answered. */
const reusable = (answer: ProbeAnswer): boolean =>
  Object.keys(answer.fields).length === 0 && answer.connection?.ok === true;
const coalesce = probeCoalescer<ProbeAnswer>(reusable);

const namesOperator = (candidate: unknown): boolean =>
  candidate !== null && typeof candidate === 'object' && Object.hasOwn(candidate, 'operator');

export const sourcesRouter = router({
  list: procedure
    .input(sourceListInput)
    .output(sourceListSchema)
    .query(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'read');
      return listSources(ctx.runtime, site);
    }),
  /** A dry run of path mappings over the documents a source already has (no upstream read, nothing changed). */
  mappingsCheck: procedure
    .input(mappingsCheckInput)
    .output(mappingsCheckSchema)
    .query(async ({ ctx, input }) => checkMappings(ctx.runtime, await requireSiteAccess(ctx, input.site, 'read'), input)),
  /** The edits waiting upstream that the selected snapshot does not have: a read-only listing, nothing stored. */
  pending: procedure
    .input(pendingInput)
    .output(pendingSchema)
    .query(async ({ ctx, input }) => pendingEdits(ctx.runtime, await requireSiteAccess(ctx, input.site, 'read'), input)),
  /** A candidate or saved source checked without writing anything: entry, credentials, connection, files. */
  probe: procedure
    .input(probeInput)
    .output(probeSchema)
    .query(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'site.admin');
      const operator = requireGrant(ctx.grant).installation;
      const run = () => probeSource(ctx.runtime, site, input, {}, { operator });
      // A candidate with `operator` settings from an organisation admin is refused alone, never coalesced.
      // The installation's answers are never handed to an organisation admin: its rules are narrower.
      return namesOperator(input.candidate) && !operator ? run() : coalesce({ operator, input }, run);
    }),
  /** One new source entry into the site's settings at the revision the caller saw; nothing is fetched. */
  add: procedure
    .input(addInput)
    .output(addSchema)
    .mutation(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'site.admin');
      return addSource(ctx.runtime, site, requireGrant(ctx.grant), input);
    }),
  /** Switches a source off: not synced, not fetched by a preview; its snapshot, pages and paths are kept. */
  disable: procedure
    .input(enabledInput)
    .output(enabledSchema)
    .mutation(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'site.admin');
      return setSourceEnabled(ctx.runtime, site, requireGrant(ctx.grant), input, false);
    }),
  /** Switches a disabled source on again; its next sync continues from its selected snapshot. */
  enable: procedure
    .input(enabledInput)
    .output(enabledSchema)
    .mutation(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'site.admin');
      return setSourceEnabled(ctx.runtime, site, requireGrant(ctx.grant), input, true);
    }),
  /** What taking a disabled source out of the site for good would do, or what is left of it; nothing is changed. */
  removePlan: procedure
    .input(removePlanInput)
    .output(removeSchema)
    .query(async ({ ctx, input }) => planRemoveSource(ctx.runtime, await requireSiteAccess(ctx, input.site, 'site.admin'), input)),
  /** Takes it out for good, a step further with each call; its pages must be off live, live is unchanged. */
  remove: procedure
    .input(removeInput)
    .output(removeSchema)
    .mutation(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'site.admin');
      return removeSource(ctx.runtime, site, requireGrant(ctx.grant), input);
    }),
  /** Reads sources into snapshots and selects them; preview and live are unchanged. Answers the operation. */
  sync: procedure
    .input(syncInput)
    .output(syncOperationSchema)
    .mutation(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'preview');
      const settings = await ctx.runtime.siteSettings(site.id);
      const targeted = 'source' in input.target ? [findSource(settings, input.target.source)] : settings.sources.filter((source) => source.enabled);
      if ('source' in input.target) refuseDisabled(targeted[0]);
      if (!input.allowWorkingFolder && targeted.some(isWorkingFolder)) throw refusal('SOURCE_WORKING_FOLDER', 'refused', 'A working-folder source is read by preview and publish directly; this client does not sync it.');
      if (input.scope) await checkSyncScope(settings, targeted, input);
      const { idempotencyKey = null, ...request } = input;
      return syncOperationSchema.parse(await executorOf(ctx.runtime).submit({ runtime: ctx.runtime, grant: requireGrant(ctx.grant), site, kind: 'sync', input: request, idempotencyKey }));
    }),
  /** A source takes over published pages that no source owns yet, at paths it owns; preview and live are unchanged. */
  adoptPages: procedure
    .input(adoptPagesInput)
    .output(adoptPagesSchema)
    .mutation(async ({ ctx, input }) => adoptPages(ctx.runtime, await requireSiteAccess(ctx, input.site, 'site.admin'), input, requireGrant(ctx.grant).principal)),
  /** A published page is fed by another item of its source from now on (plan first, then `confirm`); preview and live are unchanged. */
  replacePage: procedure
    .input(replacePageInput)
    .output(replacePageSchema)
    .mutation(async ({ ctx, input }) => replacePage(ctx.runtime, await requireSiteAccess(ctx, input.site, 'site.admin'), input, requireGrant(ctx.grant).principal)),
  /** The pages of a project folder into its `cli-push` source, then its sync. Answers the sync operation. */
  push: procedure
    .input(pushInput)
    .output(syncOperationSchema)
    .mutation(async ({ ctx, input }) => syncOperationSchema.parse(await pushPages(ctx, input))),
  // What the installation offers, of no organisation: any grant may read it.
  plugins: procedure.output(pluginListSchema).query(({ ctx }) => {
    requireGrant(ctx.grant);
    return listPlugins(ctx.runtime);
  }),
});

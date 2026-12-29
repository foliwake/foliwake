// The work of `sources.replacePage`: the operator names a published page (by its path) and the source
// item that should feed it from now on (`foliwake page replace`). The page keeps its ID, so its address,
// its live version and its history stay; the item that fed it loses its binding, and the change is
// recorded in the page-replacement journal (src/sources/page-replace.ts). A sync does the same on its
// own when it is unambiguous; this is for the cases it leaves alone.
//
// `confirm: false` answers the plan and changes nothing; `confirm: true` re-checks the plan under the
// state lease (with `expect`: still the page and item the caller saw) and applies it. Preview and live
// are unchanged: the next sync reads the item as this page, the next preview/publish shows it.
import { z } from 'zod';

import { publishedPagesReader } from '../../operations/site-content.js';
import type { BindingRow, IdentityState } from '../../sources/identity.js';
import { needsLedger, verifyIdentity } from '../../sources/identity.js';
import { type Replacement, commitReplacements } from '../../sources/page-replace.js';
import { type SourceSite, readManifest, readPublishedPages, readSelection, withStateLease } from '../../sources/snapshots.js';
import { refusal } from '../errors.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { credentialedSite } from '../sites/settings.js';

export const replacePageInput = z.strictObject({
  site: z.string().min(1),
  /** The page path (as the site serves it) of the page that is live or in preview. */
  path: z.string().min(1).max(1000).startsWith('/'),
  /** The native ID of the source item that should feed it (a Drive file ID), as its source lists it. */
  with: z.string().min(1).max(500),
  /** false: answer the plan only. */
  confirm: z.boolean(),
  /** With `confirm`: the page and the item that fed it as the plan showed them; refused when either changed. */
  expect: z.strictObject({ pageId: z.string().min(1), from: z.string().min(1) }).optional(),
});

const item = z.object({ nativeId: z.string(), document: z.string().nullable() });

export const replacePageSchema = z.object({
  site: z.string(),
  applied: z.boolean(),
  plan: z.object({
    pageId: z.string(),
    path: z.string(),
    /** Where the page is at that path now. */
    channels: z.array(z.enum(['live', 'preview'])),
    source: z.string(),
    /** The item that feeds the page now; `present`: still listed in the source's selected snapshot. */
    from: item.extend({ present: z.boolean() }),
    /** The item that will feed it, and the page path it reads as now. */
    to: item.extend({ path: z.string() }),
    /** An unpublished page the new item fed until now: it loses that item (null: none). */
    drops: z.string().nullable(),
  }),
  /** Fixed texts written by core. */
  warnings: z.array(z.object({ code: z.string(), message: z.string() })),
});

type Plan = z.output<typeof replacePageSchema>['plan'];
type Warning = z.output<typeof replacePageSchema>['warnings'][number];

const OLD_PRESENT: Warning = {
  code: 'PAGE_REPLACE_OLD_PRESENT',
  message: 'The item that feeds this page now is still in the source. Delete it there (or exclude it with an `ignore` mapping rule) before the next sync, or that sync refuses it: it would claim this page again.',
};
const MOVES: Warning = { code: 'PAGE_REPLACE_MOVES', message: 'The new item reads as another page path: the page moves there when it is next published.' };

const retiredSource = () =>
  refusal(
    'SOURCE_RETIRED',
    'refused',
    'The source of this page was removed from the site for good: the page can be read and taken off live, not fed again.',
  );

async function planOf(config: SourceSite, state: IdentityState, path: string, nativeId: string): Promise<{ plan: Plan; warnings: Warning[]; replacement: Replacement }> {
  const holders = state.ledger.filter((row) => row.live_path === path || row.preview_path === path);
  if (holders.length === 0) throw refusal('PAGE_NOT_FOUND', 'not_found', 'No page is live or in preview at this path.');
  if (holders.length > 1) throw refusal('PAGE_REPLACE_AMBIGUOUS', 'conflict', 'One page is live and another is in preview at this path; publish or remove one of them from preview first.');
  const page = holders[0];
  const bound = state.bindings.find((b) => b.page_id === page.page_id);
  if (!bound) throw refusal('PAGE_REPLACE_UNBOUND', 'refused', 'This page is not fed by an item of a content source; there is nothing to replace.');
  if (state.retired.some((row) => row.source === bound.source)) throw retiredSource();
  const selection = await readSelection(config, bound.source);
  if (!selection) throw refusal('SOURCE_NOT_SYNCED', 'refused', 'The source of this page has no selected snapshot; sync it first.');
  const items = (await readManifest(config, bound.source, selection.snapshot)).items;
  const target = items.find((i) => i.native_id === nativeId);
  if (!target) throw refusal('PAGE_REPLACE_ITEM_UNKNOWN', 'not_found', "The source of this page has no such item in its selected snapshot; sync the source first, then name the item by its ID (`source sync --json` lists the items' native_id).");
  if (nativeId === bound.native_id) throw refusal('PAGE_REPLACE_SAME', 'refused', 'This item already feeds the page; nothing to replace.');
  const other = state.bindings.find((b) => b.source === bound.source && b.native_id === nativeId);
  const otherRow = other ? state.ledger.find((row) => row.page_id === other.page_id) : undefined;
  if (otherRow && (otherRow.live_path !== null || otherRow.preview_path !== null)) {
    throw refusal('PAGE_REPLACE_ITEM_PUBLISHED', 'refused', 'That item feeds another page that is live or in preview; unpublish it or remove it from preview first.');
  }
  const old = items.find((i) => i.native_id === bound.native_id);
  const channels = [...(page.live_path === path ? ['live' as const] : []), ...(page.preview_path === path ? ['preview' as const] : [])];
  const plan: Plan = {
    pageId: page.page_id,
    path,
    channels,
    source: bound.source,
    from: { nativeId: bound.native_id, document: old?.document ?? null, present: old !== undefined },
    to: { nativeId, document: target.document, path: target.path },
    drops: other?.page_id ?? null,
  };
  const warnings = [...(old ? [OLD_PRESENT] : []), ...(target.path !== path ? [MOVES] : [])];
  const replacement: Replacement = {
    source: bound.source,
    pageId: page.page_id,
    path,
    channels,
    oldNativeId: bound.native_id,
    newNativeId: nativeId,
    basis: bound.basis,
    oldDocument: plan.from.document,
    newDocument: target.document,
    newTitle: null,
    droppedPageId: plan.drops,
  };
  return { plan, warnings, replacement };
}

export async function replacePage(runtime: CoreRuntime, site: CoreSite, input: z.output<typeof replacePageInput>, principal: string): Promise<z.output<typeof replacePageSchema>> {
  const config = await credentialedSite(runtime, site.id);
  if (!needsLedger(config.sources)) throw refusal('PAGE_REPLACE_UNSUPPORTED', 'refused', 'This site publishes its pages by their front-matter ids (one folder); pages are not bound to source items.');
  const read = await readPublishedPages(config, publishedPagesReader(config));
  const now = () => new Date();
  return withStateLease(config, 'replace the source item of a page', now, async (db) => {
    const { state, verified } = verifyIdentity(db, config.id, read, now, config.sources);
    if (!verified) throw refusal('SOURCE_IDENTITY_UNVERIFIED', 'unavailable', 'The published releases of this site could not be read completely from the store; a page is only rebound against a verified history. Nothing was changed.');
    const { plan, warnings, replacement } = await planOf(config, state, input.path, input.with);
    if (!input.confirm) return { site: config.id, applied: false, plan, warnings };
    if (input.expect && (input.expect.pageId !== plan.pageId || input.expect.from !== plan.from.nativeId)) {
      throw refusal('PAGE_REPLACE_CHANGED', 'conflict', 'The page at this path or the item that feeds it changed since the plan was shown; look at the plan again.');
    }
    const row: BindingRow = { site: config.id, source: replacement.source, native_id: replacement.newNativeId, page_id: replacement.pageId, basis: replacement.basis, created_at: now().toISOString() };
    commitReplacements(db, config.id, [row], [replacement], { now, by: principal, reason: 'command' });
    return { site: config.id, applied: true, plan, warnings };
  });
}

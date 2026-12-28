// `channels.changes` with `detail`: how the preview differs from live, and above all what pages would lose
// (docs/contracts/release-diff.md). Both releases are read once and pinned; the cursor of a long list names both, and
// a ref that moved while an answer was made is told in it. Reads only.
import type { z } from 'zod';

import {
  type ChannelRelease,
  type PreviewChanges,
  changesBetween,
  readChannelRef,
  readChannelRelease,
} from '../../operations/preview-changes.js';
import { partsShown } from '../../operations/release-diff/parts-shown.js';
import type { Channel, SiteRefRecord } from '../../publish/records.js';
import { digestRecord } from '../../shared/canonical.js';
import type { CredentialedSite } from '../../sites/config.js';
import type { ItemsNow } from '../../inspect/items-now.js';
import { refusal } from '../errors.js';
import { itemsNow } from '../media/items-now.js';
import { type SiteReads, chromeOf } from '../pages/channel-sides.js';
import { decodeCursor, encodeCursor, pageOf } from '../pages/cursor.js';
import { keptOr } from '../pages/view-cache.js';
import type { CoreSite } from '../runtime.js';
import { fieldScrubberFor, scrubberFor } from '../scrub.js';
import type { CoreContext } from '../trpc.js';
import { type ChangeDetail, type ChangeWarning, DETAIL_PAGES_MAX } from './change-detail-schema.js';
import { type RowContext, changeRows, changedPageOf, compareRows, itemsIn, warningsIn } from './change-rows.js';
import { type PinnedPair, type PinnedRelease, pairFacts } from './release-facts.js';
import type { changesInput, changesSchema } from './schemas.js';
import { selectedChanges } from './select.js';

type Input = z.output<typeof changesInput>;
type Changes = z.output<typeof changesSchema>;

/** What one request reads with. */
export interface DetailReads extends Omit<SiteReads, 'site'> {
  ctx: CoreContext;
  site: CoreSite;
  config: CredentialedSite;
}

/** How long the media catalog may take to say what its items are now. */
const NAMES_WITHIN_MS = 10_000;

/** How often the releases are read before a site that goes on changing is told to be one. */
const TRIES = 2;

export const previewChanged = () =>
  refusal('PREVIEW_CHANGED', 'conflict', 'The preview changed since you read it; preview again.');

const changing = () =>
  refusal('SITE_CHANGING', 'busy', 'The site is being previewed or published right now; ask again in a moment.');

const siteReads = ({ runtime, site, store }: DetailReads): SiteReads => ({ runtime, site: site.id, store });

const readRefs = ({ store }: DetailReads) =>
  Promise.all([readChannelRef(store, 'preview'), readChannelRef(store, 'live')]);

/** The release a ref names, kept in this process by its ID: its records never change. */
async function pinned(reads: DetailReads, channel: Channel, ref: SiteRefRecord): Promise<PinnedRelease> {
  const { runtime, site, store } = reads;
  const id = ref.site_release;
  const read = (): Promise<ChannelRelease> => readChannelRelease(store, channel, id);
  return { ref, ...(await keptOr(runtime, site.id, JSON.stringify(['release', channel, id]), read)) };
}

async function readPair(reads: DetailReads, expected: string): Promise<PinnedPair> {
  const [preview, live] = await readRefs(reads);
  if (preview === null || preview.site_release !== expected) throw previewChanged();
  return { preview: await pinned(reads, 'preview', preview), live: live && (await pinned(reads, 'live', live)) };
}

/** The two releases, and what differs between exactly these: a selection is resolved against the same live. */
async function pairAndChanges(reads: DetailReads, { preview, select }: Input) {
  for (let turn = 0; turn < TRIES; turn += 1) {
    const pair = await readPair(reads, preview);
    if (select === undefined) return { pair, changes: changesBetween(pair.preview, pair.live) };
    const changes = await selectedChanges(reads.runtime, reads.site, { preview, select });
    if (changes.live === (pair.live?.id ?? null)) return { pair, changes };
  }
  throw changing();
}

/** The header and footer pages of each channel, by the code each runs; null when a code's records cannot be read. */
async function readParts(reads: DetailReads, { preview, live }: PinnedPair): Promise<RowContext['parts']> {
  const partsOf = async (release: PinnedRelease | null) => {
    if (release === null) return partsShown(null, { entries: {} });
    return partsShown(await chromeOf(siteReads(reads), { code: release.sr.code_release }), release.cr);
  };
  try {
    return { preview: await partsOf(preview), live: await partsOf(live) };
  } catch (error) {
    reads.runtime.logDetail(`release detail: the header and footer were not read: ${String(error)}`);
    return null;
  }
}

async function readNames({ ctx, site, store }: DetailReads, ids: readonly string[]) {
  const none: { state: ItemsNow['state'] | null; items: ItemsNow['items'] } = { state: null, items: new Map() };
  return ids.length === 0 ? none : itemsNow(ctx, site, ids, { reads: store, withinMs: NAMES_WITHIN_MS });
}

/** Whether a ref names another release than the one that was compared. */
async function movedSince(reads: DetailReads, { preview, live }: PinnedPair): Promise<ChangeWarning[]> {
  const [previewNow, liveNow] = await readRefs(reads);
  const warnings: ChangeWarning[] = [];
  if (previewNow?.site_release !== preview.id) warnings.push({ code: 'PREVIEW_MOVED', page: null });
  if ((liveNow?.site_release ?? null) !== (live?.id ?? null)) warnings.push({ code: 'LIVE_MOVED', page: null });
  return warnings;
}

const NOT_COMPARED: ReadonlySet<ChangeWarning['code']> = new Set(['PAGE_NOT_COMPARED', 'PARTS_NOT_KNOWN']);

function generalWarnings(changes: PreviewChanges, partsKnown: boolean): ChangeWarning[] {
  const warnings: ChangeWarning[] = [];
  if (changes.onlyLive.length > 0) warnings.push({ code: 'PAGES_ONLY_ON_LIVE', page: null });
  if (!partsKnown) warnings.push({ code: 'PARTS_NOT_KNOWN', page: null });
  return warnings;
}

async function detailOf(
  reads: DetailReads,
  input: Input,
  { pair, changes }: { pair: PinnedPair; changes: PreviewChanges },
): Promise<ChangeDetail> {
  const { privateValues } = reads.site;
  const [scrub, scrubName] = [scrubberFor(privateValues), fieldScrubberFor(privateValues)];
  const releases = { preview: pair.preview.id, live: pair.live?.id ?? null };
  const scope = `changes:${digestRecord(input.select ?? null)}`;
  const after = decodeCursor(input.cursor, releases, scope);
  const rows = changeRows(pair, changes);
  const { page, more } = pageOf(rows, after, input.limit ?? DETAIL_PAGES_MAX);
  const facts = await pairFacts(reads.config, pair, scrub);
  const parts = await readParts(reads, pair);
  const compared = await compareRows(reads.store, page);
  const names = await readNames(reads, itemsIn(compared));
  const context: RowContext = { pair, parts, items: names.items, scrub, scrubName };
  const told = [...warningsIn(compared), ...generalWarnings(changes, parts !== null)];
  return {
    ...facts,
    warnings: [...told, ...(await movedSince(reads, pair))],
    complete: !told.some(({ code }) => NOT_COMPARED.has(code)),
    partsKnown: parts !== null,
    names: names.state,
    total: rows.length,
    pages: compared.map((row) => changedPageOf(row, context)),
    cursor: more ? encodeCursor(releases, scope, page.at(-1)!) : null,
  };
}

/** The answer of `channels.changes` with `detail`, from the store and the settings of `reads`. */
export async function detailedChanges(reads: DetailReads, input: Input): Promise<Changes> {
  const read = await pairAndChanges(reads, input);
  return { ...read.changes, preview: input.preview, detail: await detailOf(reads, input, read) };
}

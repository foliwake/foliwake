// `channels.changes` with `detail`: how the preview differs from live, and above all what pages would lose
// (docs/contracts/release-diff.md). Both releases are read once and pinned; the cursor of a long list names both, and
// a ref that moved while an answer was made is told in it. Reads only.
import type { z } from 'zod';

import {
  type ChannelRelease,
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
import { type Chrome, type SiteReads, chromeOf } from '../pages/channel-sides.js';
import { decodeCursor, encodeCursor, pageOf } from '../pages/cursor.js';
import { sideOfRecords } from '../pages/release-sides.js';
import { keptOr } from '../pages/view-cache.js';
import { type PagesView, viewOfReleases } from '../pages/view.js';
import type { CoreSite } from '../runtime.js';
import { fieldScrubberFor, scrubberFor } from '../scrub.js';
import type { CoreContext } from '../trpc.js';
import { type ChangeDetail, type ChangeWarning, DETAIL_PAGES_MAX } from './change-detail-schema.js';
import {
  type ChangeRow,
  type PartsOfPair,
  changeRows,
  changedPageOf,
  compareRows,
  itemsIn,
  warningsIn,
} from './change-rows.js';
import { detailRights } from './detail-rights.js';
import { type LocalFacts, type PinnedPair, type PinnedRelease, pairFacts, readLocalFacts } from './release-facts.js';
import type { changesInput, changesSchema } from './schemas.js';
import { changesIn } from './select.js';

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

export const previewChanged = () =>
  refusal('PREVIEW_CHANGED', 'conflict', 'The preview changed since you read it; preview again.');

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

type Chromes = { live: Chrome; preview: Chrome };

/** The header and footer by the code each channel runs; null when a code's records cannot be read. */
async function readChromes(reads: DetailReads, { preview, live }: PinnedPair): Promise<Chromes | null> {
  const chromeOfCode = (release: PinnedRelease | null) =>
    chromeOf(siteReads(reads), release && { code: release.sr.code_release });
  try {
    return { preview: await chromeOfCode(preview), live: await chromeOfCode(live) };
  } catch (error) {
    reads.runtime.logDetail(`release detail: the header and footer were not read: ${String(error)}`);
    return null;
  }
}

function partsOf(chromes: Chromes | null, { preview, live }: PinnedPair): PartsOfPair {
  if (chromes === null) return null;
  return {
    preview: partsShown(chromes.preview, preview.cr),
    live: partsShown(chromes.live, live?.cr ?? { entries: {} }),
  };
}

/** What one answer is made of, each thing read once. */
interface AnswerParts {
  pair: PinnedPair;
  chromes: Chromes | null;
  local: LocalFacts;
}

type Told = Pick<Changes, 'live' | 'pages' | 'onlyLive' | 'selected'>;

const sideOfRelease = (channel: Channel, { id, sr, cr }: PinnedRelease) =>
  sideOfRecords(channel, id, { site: { ...sr }, content: { ...cr } });

/** The view a selection is resolved in: made of what was read, so no second read and no record of its own. */
const viewFor = ({ config }: DetailReads, { pair, chromes, local }: AnswerParts): Promise<PagesView> =>
  viewOfReleases(config, {
    preview: sideOfRelease('preview', pair.preview),
    live: pair.live && sideOfRelease('live', pair.live),
    chrome: chromes === null ? undefined : chromes.preview,
    selections: local.selections,
    inputs: local.recorded.preview?.inputs ?? null,
  });

/** What differs between exactly the two releases, and with `select` what a publication of it would send. */
async function changesOf(
  reads: DetailReads,
  { preview, select }: Input,
  parts: AnswerParts,
): Promise<{ changes: Told; marks: ChangeDetail['marks'] }> {
  if (select === undefined) return { changes: changesBetween(parts.pair.preview, parts.pair.live), marks: null };
  const view = await viewFor(reads, parts);
  const { editsKnown, dataKnown } = view;
  return { changes: changesIn(view, reads.site, { preview, select }), marks: { editsKnown, dataKnown } };
}

async function readNames({ ctx, site, store }: DetailReads, ids: readonly string[]) {
  const none = { names: null, items: new Map() as ItemsNow['items'] };
  if (ids.length === 0) return none;
  const { state, items } = await itemsNow(ctx, site, ids, { reads: store, withinMs: NAMES_WITHIN_MS });
  return { names: state === 'read' ? ('read' as const) : ('unread' as const), items };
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

function generalWarnings({ onlyLive }: Told, partsKnown: boolean): ChangeWarning[] {
  const warnings: ChangeWarning[] = [];
  if (onlyLive.length > 0) warnings.push({ code: 'PAGES_ONLY_ON_LIVE', page: null });
  if (!partsKnown) warnings.push({ code: 'PARTS_NOT_KNOWN', page: null });
  return warnings;
}

/** The pages of one answer, the cursor after them, and how each differs. */
async function comparedPages(reads: DetailReads, input: Input, rows: readonly ChangeRow[], pair: PinnedPair) {
  const releases = { preview: pair.preview.id, live: pair.live?.id ?? null };
  const scope = `changes:${digestRecord(input.select ?? null)}`;
  const after = decodeCursor(input.cursor, releases, scope);
  const { page, more } = pageOf(rows, after, input.limit ?? DETAIL_PAGES_MAX);
  const compared = await compareRows(reads.store, page);
  return { compared, cursor: more ? encodeCursor(releases, scope, page.at(-1)!) : null };
}

/** The answer of `channels.changes` with `detail`, from the store and the settings of `reads`. */
export async function detailedChanges(reads: DetailReads, input: Input): Promise<Changes> {
  const { privateValues } = reads.site;
  const [scrub, scrubName] = [scrubberFor(privateValues), fieldScrubberFor(privateValues)];
  const pair = await readPair(reads, input.preview);
  const [chromes, local] = [await readChromes(reads, pair), await readLocalFacts(reads.config, pair)];
  const { changes, marks } = await changesOf(reads, input, { pair, chromes, local });
  const parts = partsOf(chromes, pair);
  const rows = changeRows(pair, changes, parts);
  const { compared, cursor } = await comparedPages(reads, input, rows, pair);
  const rights = detailRights(reads.ctx, reads.site);
  const { names, items } = await readNames(reads, rights.items ? itemsIn(compared) : []);
  const told = [...warningsIn(compared, parts), ...generalWarnings(changes, parts !== null)];
  const detail: ChangeDetail = {
    ...pairFacts(pair, local, scrub),
    warnings: [...told, ...(await movedSince(reads, pair))],
    complete: !told.some(({ code }) => NOT_COMPARED.has(code)),
    partsKnown: parts !== null,
    names,
    marks,
    total: rows.length,
    pages: compared.map((row) => changedPageOf(row, { pair, parts, rights, items, scrub, scrubName })),
    cursor,
  };
  return { ...changes, preview: input.preview, detail };
}

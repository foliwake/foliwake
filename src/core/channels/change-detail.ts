// `channels.changes` with `detail`: how the preview differs from live, and above all what pages would lose
// (docs/contracts/release-diff.md). Both releases are read once and pinned; the cursor of a long list names both, and
// a ref that moved while an answer was made is told in it. Reads only.
import { publicOrigin } from '@foliwake/release-formats/discovery';
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';
import type { z } from 'zod';

import {
  type ChannelRelease,
  changesBetween,
  readChannelRef,
  readChannelRelease,
} from '../../operations/preview-changes.js';
import {
  type AddressGone,
  type RoleChanges,
  addressesGone,
  sitemapOfLive,
  otherAccessRules,
  roleChanges,
} from '../../operations/release-diff/addresses.js';
import { type CodeFacts, readCodeFacts, readSitemapSetting } from '../../operations/release-diff/code-facts.js';
import { type CodesRead, type OutcomeName, outcomesOf } from '../../operations/release-diff/outcomes.js';
import { partsShown } from '../../operations/release-diff/parts-shown.js';
import { redirectChanges } from './redirect-changes.js';
import { waitingCollections } from '../../collections/lookup-status.js';
import { publicationCode } from '../../publish/publication-code.js';
import type { Channel, SiteRefRecord } from '../../publish/records.js';
import { digestRecord } from '../../shared/canonical.js';
import type { CredentialedSite } from '../../sites/config.js';
import type { ItemsNow } from '../../inspect/items-now.js';
import { refusal } from '../errors.js';
import { itemsNow } from '../media/items-now.js';
import type { SiteReads } from '../pages/channel-sides.js';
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

/** What a code release decides about addresses, kept by its ID as the releases are. */
function codeFacts({ runtime, site, store }: DetailReads, code: string): Promise<CodeFacts> {
  return keptOr(runtime, site.id, JSON.stringify(['code-facts', code]), () => readCodeFacts(store, code));
}

const NO_CODE: CodeFacts = { chrome: null, hasIcon: false, query: null, access: null };

type SitemapSettings = Map<CodeFacts, SitemapSetting | null>;

interface CodesWithSitemaps extends CodesRead {
  sitemaps: SitemapSettings;
}

/** The `sitemap` line of each code that a result may run: read only when live has a sitemap that could go. */
async function sitemapSettings(
  { runtime, site, store, config }: DetailReads,
  { live }: PinnedPair,
  codes: ReadonlyArray<readonly [string, CodeFacts]>,
): Promise<SitemapSettings> {
  const settings: SitemapSettings = new Map();
  if (live === null || sitemapOfLive(live.sr, publicOrigin(config.liveUrl)) === null) return settings;
  for (const [code, facts] of codes) {
    const read = () => readSitemapSetting(store, code);
    settings.set(facts, await keptOr(runtime, site.id, JSON.stringify(['sitemap-setting', code]), read));
  }
  return settings;
}

/** The facts of every code a result may run; null when the records of one cannot be read. */
async function readCodes(reads: DetailReads, { preview, live }: PinnedPair): Promise<CodesWithSitemaps | null> {
  const newCode = live && publicationCode(preview.sr, live.sr.code_release).newCode;
  try {
    const facts = {
      preview: await codeFacts(reads, preview.sr.code_release),
      live: live === null ? NO_CODE : await codeFacts(reads, live.sr.code_release),
      newCode: newCode === null ? null : await codeFacts(reads, newCode),
    };
    const named: Array<[string, CodeFacts]> = [[preview.sr.code_release, facts.preview]];
    if (live !== null) named.push([live.sr.code_release, facts.live]);
    if (newCode !== null && facts.newCode !== null) named.push([newCode, facts.newCode]);
    return { ...facts, sitemaps: await sitemapSettings(reads, { preview, live }, named) };
  } catch (error) {
    reads.runtime.logDetail(`release detail: the records of a code release were not read: ${String(error)}`);
    return null;
  }
}

function partsOf(codes: CodesRead | null, { preview, live }: PinnedPair): PartsOfPair {
  if (codes === null) return null;
  return {
    preview: partsShown(codes.preview.chrome, preview.cr),
    live: partsShown(codes.live.chrome, live?.cr ?? { entries: {} }),
  };
}

/** What becomes of public addresses in every result; `gone` and `access` null: not known. */
interface AddressFacts {
  roles: RoleChanges;
  gone: AddressGone[] | null;
  access: OutcomeName[];
}

async function addressFacts(
  { config }: DetailReads,
  { pair, codes }: AnswerParts,
  sent: Told['pages'],
): Promise<AddressFacts> {
  const { preview, live } = pair;
  if (codes === null) return { roles: new Map(), gone: null, access: [] };
  if (live === null) return { roles: new Map(), gone: [], access: [] };
  const publication = publicationCode(preview.sr, live.sr.code_release);
  const outcomes = outcomesOf({ live, preview, sent, publication, codes });
  const closedWithoutRules = Boolean(config.deliveryCeiling);
  const sitemap = { settings: codes.sitemaps, origin: publicOrigin(config.liveUrl), closedWithoutRules };
  const from = { live, code: codes.live, outcomes, sitemap };
  return {
    roles: roleChanges(live, codes.live, outcomes),
    gone: await addressesGone(from),
    access: otherAccessRules(codes.live, outcomes),
  };
}

/** What one answer is made of, each thing read once. */
interface AnswerParts {
  pair: PinnedPair;
  codes: CodesWithSitemaps | null;
  local: LocalFacts;
}

type Told = Pick<Changes, 'live' | 'pages' | 'onlyLive' | 'selected'>;

const sideOfRelease = (channel: Channel, { id, sr, cr }: PinnedRelease) =>
  sideOfRecords(channel, id, { site: { ...sr }, content: { ...cr } });

/** The view a selection is resolved in: made of what was read, so no second read and no record of its own. */
const viewFor = ({ config }: DetailReads, { pair, codes, local }: AnswerParts): Promise<PagesView> =>
  viewOfReleases(config, {
    preview: sideOfRelease('preview', pair.preview),
    live: pair.live && sideOfRelease('live', pair.live),
    chrome: codes === null ? undefined : codes.preview.chrome,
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

const NOT_COMPARED: ReadonlySet<ChangeWarning['code']> = new Set([
  'PAGE_NOT_COMPARED',
  'PARTS_NOT_KNOWN',
  'ADDRESSES_NOT_KNOWN',
]);

function generalWarnings({ onlyLive }: Told, partsKnown: boolean, addresses: AddressFacts): ChangeWarning[] {
  const { gone, access } = addresses;
  const warnings: ChangeWarning[] = [];
  if (onlyLive.length > 0) warnings.push({ code: 'PAGES_ONLY_ON_LIVE', page: null });
  if (gone !== null && gone.length > 0) {
    const when = [...new Set(gone.flatMap((address) => address.when))];
    warnings.push({ code: 'PUBLIC_ADDRESS_GONE', page: null, when });
  }
  if (access.length > 0) warnings.push({ code: 'ACCESS_RULES_DIFFER', page: null, when: access });
  if (!partsKnown) warnings.push({ code: 'PARTS_NOT_KNOWN', page: null });
  if (gone === null) warnings.push({ code: 'ADDRESSES_NOT_KNOWN', page: null });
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
  const answerParts = { pair, codes: await readCodes(reads, pair), local: await readLocalFacts(reads.config, pair) };
  const { changes, marks } = await changesOf(reads, input, answerParts);
  const parts = partsOf(answerParts.codes, pair);
  const addresses = await addressFacts(reads, answerParts, changes.pages);
  const rows = changeRows(pair, changes, addresses.roles);
  const { compared, cursor } = await comparedPages(reads, input, rows, pair);
  const rights = detailRights(reads.ctx, reads.site);
  const { names, items } = await readNames(reads, rights.items ? itemsIn(compared) : []);
  const told = [...warningsIn(compared, addresses.roles), ...generalWarnings(changes, parts !== null, addresses)];
  const detail: ChangeDetail = {
    ...pairFacts(pair, answerParts.local, scrub),
    ...(await redirectChanges(reads.store, pair)),
    warnings: [...told, ...(await movedSince(reads, pair))],
    complete: !told.some(({ code }) => NOT_COMPARED.has(code)),
    partsKnown: parts !== null,
    addressesGone: addresses.gone,
    names,
    marks,
    total: rows.length,
    pages: compared.map((row) => changedPageOf(row, { pair, parts, rights, items, scrub, scrubName })),
    cursor,
  };
  const ofPages = { ...changes, preview: input.preview, detail };
  if (input.select) return ofPages;
  const collections = await waitingCollections(reads.store, pair.live?.sr ?? null, pair.preview.sr);
  return { ...ofPages, ...(collections.length > 0 ? { collections } : {}) };
}

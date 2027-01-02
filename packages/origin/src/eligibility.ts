// Proven-positive eligibility of code and media (contract §2.1): evidence grows only by walking a
// committed chain from its current reference; negative results are never kept.
import {
  type ContentReleaseRecord,
  type SiteReleaseId,
  type SiteRefRecord,
  type SiteReleaseRecord,
  propertyOf,
} from '@foliwake/versioned-repository/foliwake-records';
import {
  type BranchLabel,
  type BranchRefRecord,
  type BranchSelectionRecord,
  branchHostKey,
  branchLabel,
  branchNameProblem,
  branchRefKey,
} from '@foliwake/release-formats/branches';
import {
  type ChainProgress,
  type Question,
  type Visit,
  type WalkOutcome,
  assertReleaseId,
  chainOf,
  walkChain,
  walkChainWithinLimits,
} from './chain-walks.js';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { learnLookupMedia, noteLookups } from './lookup-reads.js';
import {
  LIVE_LAYOUT,
  RELEASE_ID_PATTERN,
  readCodeRelease,
  readContentRelease,
  readMutable,
  readRef,
  readSelection,
  readSiteRelease,
} from './release-reads.js';

const SELECTION_ID_PATTERN = /^sel_[0-9a-f]{32}$/;
const MAX_NEW_SELECTIONS = 100000;
// A media key, code file path or release id as a string in a Set: 172 bytes measured, with a 64-character hash.
const HEAP_BYTES_PER_EVIDENCE_KEY = 180;

function evidenceBytes(state: HandlerState): number {
  let keys = state.eligibleMedia.size + state.liveCode.size + state.committed.size + state.liveCommitted.size;
  // A learned release holds its id and its parent's.
  keys += 2 * (state.committedLearned.size + state.liveCommittedLearned.size);
  for (const files of state.codeFiles.values()) keys += files.size;
  return keys * HEAP_BYTES_PER_EVIDENCE_KEY;
}

function isEvidenceOverBudget(state: HandlerState): boolean {
  return state.limits !== null && evidenceBytes(state) > state.limits.evidenceBytes;
}

// Evidence can always be proved again, so what is over budget is dropped and not kept partly. A walk under
// way that passed kept evidence then proves no absence (chain-walks.ts), so nothing dropped answers 404. How far each
// asset was looked for stays (walk-places.ts), so a long history is still walked to its end.
function dropEvidenceIfOverBudget(state: HandlerState): void {
  if (!isEvidenceOverBudget(state)) return;
  state.log(
    `[origin] asset eligibility evidence is over its budget of ${state.limits?.evidenceBytes} bytes; ` +
      'dropped, and proved again by the next walk',
  );
  state.evidenceGeneration += 1;
  state.eligibleMedia.clear();
  state.codeFiles.clear();
  state.liveCode.clear();
  state.committed.clear();
  state.liveCommitted.clear();
  state.committedLearned.clear();
  state.liveCommittedLearned.clear();
}

/**
 * What the walks with limits have learned (chain-walks.ts): of this channel's media, or of the live chain's
 * code releases. With limits the two are walked apart, so each keeps its own progress.
 */
function progressOf(state: HandlerState, evidence: 'media' | 'live code'): ChainProgress {
  const isMedia = evidence === 'media';
  return {
    known: isMedia ? state.committed : state.liveCommitted,
    learned: isMedia ? state.committedLearned : state.liveCommittedLearned,
    generation: () => state.evidenceGeneration,
    places: isMedia ? state.mediaPlaces : state.liveCodePlaces,
  };
}

/** A walk that could not prove absence answers 503, never 404: the asset may be listed further back. */
function provedOrAbsent<T>(outcome: WalkOutcome<T>): T | null {
  if (outcome.kind === 'proved') return outcome.proof;
  if (outcome.kind === 'absent') return null;
  throw new Unavailable(`asset eligibility is unproved, so not 404: ${outcome.reason}`);
}

/** The files a code release declares, kept as evidence. */
async function codeFilesOf(state: HandlerState, codeReleaseId: string): Promise<Set<string>> {
  const kept = state.codeFiles.get(codeReleaseId);
  if (kept) return kept;
  const isCodeReleaseId = RELEASE_ID_PATTERN.test(codeReleaseId) && codeReleaseId.startsWith('cd_');
  if (!isCodeReleaseId) throw new Unavailable(`invalid code release id ${codeReleaseId}`);
  const codeRelease = await readCodeRelease(state, codeReleaseId);
  const files = new Set(Object.keys(codeRelease.files));
  state.codeFiles.set(codeReleaseId, files);
  return files;
}

async function learnCode(state: HandlerState, codeReleaseId: string): Promise<void> {
  await codeFilesOf(state, codeReleaseId);
}

function keepMediaOf(state: HandlerState, contentRelease: ContentReleaseRecord): void {
  for (const entry of Object.values(contentRelease.entries)) {
    for (const key of entry.media) state.eligibleMedia.add(key);
  }
}

async function learnMedia(state: HandlerState, siteRelease: SiteReleaseRecord): Promise<void> {
  keepMediaOf(state, await readContentRelease(state, siteRelease.content_release));
  noteLookups(state, siteRelease);
}

/** What one committed release of this channel proves: its media and, on live, its code. */
async function learnCommittedRelease(state: HandlerState, siteRelease: SiteReleaseRecord): Promise<void> {
  await learnMedia(state, siteRelease);
  if (state.channel === 'live') {
    await learnCode(state, siteRelease.code_release);
    state.liveCode.add(siteRelease.code_release);
  } else if (propertyOf(siteRelease, 'preview_update') === 'migration') {
    await learnCode(state, siteRelease.code_release);
    state.migrationCode.add(siteRelease.code_release);
  }
}

// This channel's chain: media (and, on live, code).
function walkCommitted(state: HandlerState, siteRef?: SiteRefRecord | null): Promise<void> {
  const learn = (siteRelease: SiteReleaseRecord): Promise<void> => learnCommittedRelease(state, siteRelease);
  return walkChain(chainOf(state, state.layout), state.committed, learn, siteRef);
}

async function learnLiveCode(state: HandlerState, siteRelease: SiteReleaseRecord): Promise<void> {
  await learnCode(state, siteRelease.code_release);
  state.liveCode.add(siteRelease.code_release);
}

// Preview listener: code of the committed live chain (no content read).
function walkLiveCode(state: HandlerState, liveRef?: SiteRefRecord | null): Promise<void> {
  const learn = (siteRelease: SiteReleaseRecord): Promise<void> => learnLiveCode(state, siteRelease);
  return walkChain(chainOf(state, LIVE_LAYOUT), state.liveCommitted, learn, liveRef);
}

/** Preview listener: the code of the release live now, unless a walk already learned it. Returns the reference. */
async function learnLiveHeadCode(state: HandlerState): Promise<SiteRefRecord | null> {
  const liveRef = await readRef(state, LIVE_LAYOUT);
  const id = liveRef?.site_release;
  if (!id || state.liveCommitted.has(id)) return liveRef;
  assertReleaseId(id);
  await learnLiveCode(state, await readSiteRelease(state, id, LIVE_LAYOUT));
  return liveRef;
}

// A present, non-retired branch reference must name a branch whose label it is stored
// under; otherwise trusted, as readBranchRef() in src/branches/names.ts does.
export function ownBranchRef(label: BranchLabel, found: unknown): BranchRefRecord {
  const branch = propertyOf(found, 'branch');
  if (typeof branch !== 'string' || branchNameProblem(branch) || branchLabel(branch) !== label) {
    throw new Unavailable(`branch reference ${branchRefKey(label)} does not belong to label ${label}`);
  }
  return found as BranchRefRecord;
}

/** The selections from `head` back to the first one already seen, newest first. */
async function readNewSelections(
  state: HandlerState,
  label: BranchLabel,
  head: string | null,
  seen: Set<string>,
): Promise<Array<{ id: string; selection: BranchSelectionRecord }>> {
  const discovered: Array<{ id: string; selection: BranchSelectionRecord }> = [];
  let id = head;
  while (id && !seen.has(id)) {
    if (!SELECTION_ID_PATTERN.test(id) || discovered.length > MAX_NEW_SELECTIONS) {
      throw new Unavailable(`invalid selection id ${id}`);
    }
    const selection: BranchSelectionRecord = await readSelection(state, label, id);
    discovered.push({ id, selection });
    id = selection.parent;
  }
  return discovered;
}

// Preview listener: committed selection history of one branch, newest first,
// down to the first selection already known. Returns false if the branch
// has no reference.
export async function walkBranch(state: HandlerState, label: BranchLabel, knownRef?: unknown): Promise<boolean> {
  const found = knownRef === undefined ? await readMutable(state, branchRefKey(label)) : knownRef;
  if (!found) return false;
  if (propertyOf(found, 'retired') != null) {
    // Deleted branch (branch delete): no host serves it any more.
    forgetBranch(state, label);
    return false;
  }
  const branchRef = ownBranchRef(label, found);
  const seen = state.branchSeen.get(label) ?? new Set<string>();
  const discovered = await readNewSelections(state, label, branchRef.selection, seen);
  const codes = state.branchCode.get(label) ?? new Set<string>();
  for (const { selection } of discovered) {
    await learnCode(state, selection.code_release);
    codes.add(selection.code_release);
  }
  for (const { id } of discovered) seen.add(id);
  state.branchSeen.set(label, seen);
  state.branchCode.set(label, codes);
  return true;
}

// Without limits: the release this channel serves now first, which proves nearly every request a restarted
// origin gets in three or four reads (reference, site, content and, on live or for a migration preview, code
// release). Only then a walk of the whole history, which proves everything older and is not walked again once
// it completed. Misses that arrive together each start a walk; they share each record read, not the walk.
// `learnMore`: what is read only when the releases themselves prove nothing; a failure of it, if there was one.
type LearnMore = () => Promise<Unavailable | null>;
async function isEligible(state: HandlerState, check: () => boolean, learnMore?: LearnMore): Promise<boolean> {
  if (check()) return true;
  const siteRef = await readRef(state, state.layout);
  // A reference that names no release is no reference, as in releasesOfChain().
  if (!siteRef?.site_release) return check();
  const isLearnedNow = await learnedCurrentRelease(state, siteRef.site_release);
  if (isLearnedNow && check()) return true;
  await learnMore?.();
  if (check()) return true;
  await walkCommitted(state, siteRef);
  if (check()) return true;
  const failure = await learnMore?.();
  const isProved = check();
  if (failure && !isProved) throw failure;
  return isProved;
}

/** Learns the release a reference names, unless a walk already did. True when it was learned now. */
async function learnedCurrentRelease(state: HandlerState, id: SiteReleaseId): Promise<boolean> {
  if (state.committed.has(id)) return false;
  assertReleaseId(id);
  await learnCommittedRelease(state, await readSiteRelease(state, id));
  return true;
}

/** The first of `keys` the evidence proves, in their order, or null. */
function firstProvedMedia(state: HandlerState, keys: readonly string[]): string | null {
  return keys.find((key) => state.eligibleMedia.has(key)) ?? null;
}

/** The first of `keys`, in their order, that an entry of the content release lists, or null. */
function firstListedMedia(contentRelease: ContentReleaseRecord, keys: readonly string[]): string | null {
  const entries = Object.values(contentRelease.entries);
  return keys.find((key) => entries.some((entry) => entry.media.includes(key))) ?? null;
}

// One release of a media walk: always checked for the keys; its media kept only within the budget.
async function visitForMedia(state: HandlerState, siteRelease: SiteReleaseRecord, keys: readonly string[]) {
  const contentRelease = await readContentRelease(state, siteRelease.content_release);
  const retained = !isEvidenceOverBudget(state);
  if (retained) keepMediaOf(state, contentRelease);
  return { proof: firstListedMedia(contentRelease, keys), retained } satisfies Visit<string>;
}

// With limits: the current release first, so that the usual request walks no history, then history, up
// to the release that lists one of the keys. What is over budget is dropped once this request has its answer.
async function eligibleMediaKeyWithinLimits(state: HandlerState, keys: readonly string[]): Promise<string | null> {
  const proved = firstProvedMedia(state, keys);
  if (proved !== null) return proved;
  dropEvidenceIfOverBudget(state);
  try {
    const question: Question<string> = {
      id: keys.join(' '),
      visit: (siteRelease) => visitForMedia(state, siteRelease, keys),
      provedByKept: () => firstProvedMedia(state, keys),
    };
    const progress = progressOf(state, 'media');
    return provedOrAbsent(await walkChainWithinLimits(chainOf(state, state.layout), progress, question));
  } finally {
    dropEvidenceIfOverBudget(state);
  }
}

// Which code releases are on the live chain takes only the site release records, and those ids are all
// that is kept of the walk (within the budget): no file names, and the walk stops at the release asked for.
async function isOnLiveChainWithinLimits(state: HandlerState, codeReleaseId: string): Promise<boolean> {
  if (state.liveCode.has(codeReleaseId)) return true;
  const visit = async (siteRelease: SiteReleaseRecord): Promise<Visit<true>> => {
    const retained = !isEvidenceOverBudget(state);
    if (retained) state.liveCode.add(siteRelease.code_release);
    return { proof: siteRelease.code_release === codeReleaseId ? true : null, retained };
  };
  const provedByKept = (): true | null => (state.liveCode.has(codeReleaseId) ? true : null);
  const question: Question<true> = { id: codeReleaseId, visit, provedByKept };
  const outcome = await walkChainWithinLimits(chainOf(state, LIVE_LAYOUT), progressOf(state, 'live code'), question);
  return provedOrAbsent(outcome) ?? false;
}

// With limits: file names are read only for the code release asked for, and checked in that record itself,
// so evidence another request drops meanwhile cannot turn the answer into a 404.
async function isLiveCodeEligibleWithinLimits(
  state: HandlerState,
  codeReleaseId: string,
  filePath: string,
): Promise<boolean> {
  if (state.liveCode.has(codeReleaseId) && declaresFile(state, codeReleaseId, filePath)) return true;
  dropEvidenceIfOverBudget(state);
  try {
    if (!(await isOnLiveChainWithinLimits(state, codeReleaseId))) return false;
    return (await codeFilesOf(state, codeReleaseId)).has(filePath);
  } finally {
    dropEvidenceIfOverBudget(state);
  }
}

function declaresFile(state: HandlerState, codeReleaseId: string, filePath: string): boolean {
  return state.codeFiles.get(codeReleaseId)?.has(filePath) ?? false;
}

/**
 * The first of `keys` (in their order) that this channel's committed chain lists, or null. One chain walk
 * answers for all of them, so a key that is listed under none costs the reads of one key.
 */
export async function eligibleMediaKey(state: HandlerState, keys: readonly string[]): Promise<string | null> {
  if (state.limits) return eligibleMediaKeyWithinLimits(state, keys);
  const isAnyProved = (): boolean => firstProvedMedia(state, keys) !== null;
  const isProved = await isEligible(state, isAnyProved, () => learnLookupMedia(state));
  return isProved ? firstProvedMedia(state, keys) : null;
}

export function isLiveCodeEligible(state: HandlerState, codeReleaseId: string, filePath: string): Promise<boolean> {
  if (state.limits) return isLiveCodeEligibleWithinLimits(state, codeReleaseId, filePath);
  return isEligible(state, () => state.liveCode.has(codeReleaseId) && declaresFile(state, codeReleaseId, filePath));
}

// Preview code: declared file of a code release in the requesting branch's
// committed history, in committed live history (contract §3.4.1 item 5), or
// named by a committed migration preview, whose code is not live until it commits.
export async function isPreviewCodeEligible(
  state: HandlerState,
  label: BranchLabel,
  codeReleaseId: string,
  filePath: string,
): Promise<boolean> {
  const check = (): boolean => {
    const isOnLiveChain = state.liveCode.has(codeReleaseId);
    const isOnBranch = state.branchCode.get(label)?.has(codeReleaseId) ?? false;
    const isOnMigration = state.migrationCode.has(codeReleaseId);
    return (isOnLiveChain || isOnBranch || isOnMigration) && declaresFile(state, codeReleaseId, filePath);
  };
  if (check()) return true;
  // The release live now first: its code is what a restarted origin is asked for most. Branch evidence is
  // learned only by walkBranch(), whose cached positives are dropped when a request finds the branch deleted.
  const liveRef = await learnLiveHeadCode(state);
  if (check()) return true;
  await walkLiveCode(state, liveRef);
  if (check()) return true;
  await walkCommitted(state);
  if (check()) return true;
  await walkBranch(state, label);
  return check();
}

// Explicit branch hosts must name an existing branch. A seen label is a
// cached positive until a page request on it finds the branch deleted
// (retired ref): then its evidence is dropped (forgetBranch), so its code and
// media stop loading on its hosts too.
export async function branchExists(state: HandlerState, label: BranchLabel): Promise<boolean> {
  if (state.branchSeen.has(label)) return true;
  return walkBranch(state, label);
}

export function forgetBranch(state: HandlerState, label: BranchLabel): void {
  state.branchSeen.delete(label);
  state.branchCode.delete(label);
}

// Readable branch host (`feature-hero.<previewBaseHost>`): one read of its
// explicit mapping record per request; the label it names, or null when no
// branch owns the name. The record must name the host and a branch whose
// label it carries; anything else is treated as unowned.
export async function readableHostLabel(state: HandlerState, name: string): Promise<BranchLabel | null> {
  const record = await readMutable(state, branchHostKey(name));
  if (!record) return null;
  const isActiveMapping =
    propertyOf(record, 'schema') === 'branch-host/1' &&
    propertyOf(record, 'state') === 'active' &&
    propertyOf(record, 'host') === name;
  if (!isActiveMapping) return null;
  const branch = propertyOf(record, 'branch');
  if (typeof branch !== 'string' || branchNameProblem(branch)) return null;
  const label = branchLabel(branch);
  return propertyOf(record, 'label') === label ? label : null;
}

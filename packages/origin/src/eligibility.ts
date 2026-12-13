// Proven-positive eligibility of code and media (contract §2.1): evidence grows only by walking a
// committed chain from its current reference; negative results are never kept.
import {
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
import { assertReleaseId, walkChain, walkChainUntil } from './chain-walks.js';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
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
  for (const files of state.codeFiles.values()) keys += files.size;
  return keys * HEAP_BYTES_PER_EVIDENCE_KEY;
}

function isEvidenceOverBudget(state: HandlerState): boolean {
  return state.limits !== null && evidenceBytes(state) > state.limits.evidenceBytes;
}

// Evidence can always be proved again, so what is over budget is dropped and not kept partly.
function dropEvidenceIfOverBudget(state: HandlerState): void {
  if (!isEvidenceOverBudget(state)) return;
  state.log(`[origin] asset eligibility evidence is over its budget of ${state.limits?.evidenceBytes} bytes; proving it again, and an asset only an older release lists can answer 404`);
  state.eligibleMedia.clear();
  state.codeFiles.clear();
  state.liveCode.clear();
  state.committed.clear();
  state.liveCommitted.clear();
}

async function learnCode(state: HandlerState, codeReleaseId: string): Promise<void> {
  if (state.codeFiles.has(codeReleaseId)) return;
  const isCodeReleaseId = RELEASE_ID_PATTERN.test(codeReleaseId) && codeReleaseId.startsWith('cd_');
  if (!isCodeReleaseId) throw new Unavailable(`invalid code release id ${codeReleaseId}`);
  const codeRelease = await readCodeRelease(state, codeReleaseId);
  state.codeFiles.set(codeReleaseId, new Set(Object.keys(codeRelease.files)));
}

async function learnMedia(state: HandlerState, siteRelease: SiteReleaseRecord): Promise<void> {
  const contentRelease = await readContentRelease(state, siteRelease.content_release);
  for (const entry of Object.values(contentRelease.entries)) {
    for (const key of entry.media) state.eligibleMedia.add(key);
  }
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
  return walkChain(state, state.layout, state.committed, learn, siteRef);
}

async function learnLiveCode(state: HandlerState, siteRelease: SiteReleaseRecord): Promise<void> {
  await learnCode(state, siteRelease.code_release);
  state.liveCode.add(siteRelease.code_release);
}

// Preview listener: code of the committed live chain (no content read).
function walkLiveCode(state: HandlerState, liveRef?: SiteRefRecord | null): Promise<void> {
  const learn = (siteRelease: SiteReleaseRecord): Promise<void> => learnLiveCode(state, siteRelease);
  return walkChain(state, LIVE_LAYOUT, state.liveCommitted, learn, liveRef);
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

/** A selection record, trusted as readSelection() says; JSON that is no object is unreadable (503). */
async function readSelectionRecord(
  state: HandlerState,
  label: BranchLabel,
  id: string,
): Promise<BranchSelectionRecord> {
  const selection: unknown = await readSelection(state, label, id);
  if (typeof selection !== 'object' || selection === null) {
    throw new Unavailable(`selection ${id} of branch ${label} is not a record`);
  }
  return selection as BranchSelectionRecord;
}

/** The code file a request asks for. */
interface AskedCodeFile {
  codeReleaseId: string;
  filePath: string;
}

/**
 * Preview listener: the code of the selection a branch names now, kept only when it is the code release asked
 * for and declares the file asked for: a request keeps no branch evidence it does not answer with. A retired
 * reference drops the branch's evidence, as walkBranch() does.
 */
async function learnBranchHeadCode(state: HandlerState, label: BranchLabel, asked: AskedCodeFile): Promise<void> {
  const found = await readMutable(state, branchRefKey(label));
  if (!found) return;
  if (propertyOf(found, 'retired') != null) return forgetBranch(state, label);
  const head = ownBranchRef(label, found).selection;
  if (state.branchSeen.get(label)?.has(head)) return;
  if (!SELECTION_ID_PATTERN.test(head)) throw new Unavailable(`invalid selection id ${head}`);
  const selection = await readSelectionRecord(state, label, head);
  if (selection.code_release !== asked.codeReleaseId) return;
  await learnCode(state, asked.codeReleaseId);
  if (!declaresFile(state, asked.codeReleaseId, asked.filePath)) return;
  const codes = state.branchCode.get(label) ?? new Set<string>();
  state.branchCode.set(label, codes.add(asked.codeReleaseId));
}

// The head is a shortcut, not a gate: what it cannot read proves nothing and fails nothing here, so that code
// on the live chain is served as before. walkBranch() reads the reference again and reports the problem.
async function tryLearnBranchHeadCode(state: HandlerState, label: BranchLabel, asked: AskedCodeFile): Promise<void> {
  try {
    await learnBranchHeadCode(state, label, asked);
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
  }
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
    const selection = await readSelectionRecord(state, label, id);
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
// origin gets in three or four reads (reference, site, content and, on live, code release). Only then a walk
// of the whole history, which proves everything older and is not walked again once it completed. Misses that
// arrive together each start a walk; they share each record read, not the walk.
async function isEligible(state: HandlerState, check: () => boolean): Promise<boolean> {
  if (check()) return true;
  const siteRef = await readRef(state, state.layout);
  // A reference that names no release is no reference, as in releasesOfChain().
  if (!siteRef?.site_release) return check();
  const isLearnedNow = await learnedCurrentRelease(state, siteRef.site_release);
  if (isLearnedNow && check()) return true;
  await walkCommitted(state, siteRef);
  return check();
}

/** Learns the release a reference names, unless a walk already did. True when it was learned now. */
async function learnedCurrentRelease(state: HandlerState, id: SiteReleaseId): Promise<boolean> {
  if (state.committed.has(id)) return false;
  assertReleaseId(id);
  await learnCommittedRelease(state, await readSiteRelease(state, id));
  return true;
}

/** The release live now, which is what nearly every asset request is for. Null when nothing is published. */
async function readCurrentRelease(state: HandlerState): Promise<SiteReleaseRecord | null> {
  const siteRef = await readRef(state, state.layout);
  return siteRef ? readSiteRelease(state, siteRef.site_release) : null;
}

/** The first of `keys` the evidence proves, in their order, or null. */
function firstProvedMedia(state: HandlerState, keys: readonly string[]): string | null {
  return keys.find((key) => state.eligibleMedia.has(key)) ?? null;
}

// With limits: the current release first, so that the usual request walks no history, then history, up
// to the release that lists one of the keys. What is over budget is dropped once this request has its answer.
async function eligibleMediaKeyWithinLimits(state: HandlerState, keys: readonly string[]): Promise<string | null> {
  const proved = firstProvedMedia(state, keys);
  if (proved !== null) return proved;
  dropEvidenceIfOverBudget(state);
  const current = await readCurrentRelease(state);
  if (!current) return null;
  await learnMedia(state, current);
  if (firstProvedMedia(state, keys) === null) await walkCommittedUntilMediaProved(state, keys);
  const found = firstProvedMedia(state, keys);
  dropEvidenceIfOverBudget(state);
  return found;
}

function walkCommittedUntilMediaProved(state: HandlerState, keys: readonly string[]): Promise<void> {
  return walkChainUntil(state, state.layout, state.committed, async (siteRelease) => {
    if (isEvidenceOverBudget(state)) return false;
    await learnMedia(state, siteRelease);
    return firstProvedMedia(state, keys) !== null;
  });
}

// Which code releases are on the live chain takes only the site release records, and those ids are all
// that is kept of the walk: no file names, and the walk stops at the release asked for.
function walkLiveCodeUntilFound(state: HandlerState, codeReleaseId: string): Promise<void> {
  return walkChainUntil(state, LIVE_LAYOUT, state.liveCommitted, (siteRelease) => {
    state.liveCode.add(siteRelease.code_release);
    return siteRelease.code_release === codeReleaseId;
  });
}

// With limits: file names are read only for the code release asked for.
async function isLiveCodeEligibleWithinLimits(state: HandlerState, codeReleaseId: string, filePath: string): Promise<boolean> {
  const isOnChain = (): boolean => state.liveCode.has(codeReleaseId);
  if (isOnChain() && declaresFile(state, codeReleaseId, filePath)) return true;
  dropEvidenceIfOverBudget(state);
  if (!isOnChain()) await walkLiveCodeUntilFound(state, codeReleaseId);
  if (!isOnChain()) return false;
  await learnCode(state, codeReleaseId);
  const isDeclared = declaresFile(state, codeReleaseId, filePath);
  dropEvidenceIfOverBudget(state);
  return isDeclared;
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
  return (await isEligible(state, isAnyProved)) ? firstProvedMedia(state, keys) : null;
}

export function isLiveCodeEligible(
  state: HandlerState,
  codeReleaseId: string,
  filePath: string,
): Promise<boolean> {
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
  // Heads first: what a restarted origin is asked for is nearly always the code of the release live now or of
  // the branch's selection. Only then whole histories.
  const liveRef = await learnLiveHeadCode(state);
  if (check()) return true;
  await tryLearnBranchHeadCode(state, label, { codeReleaseId, filePath });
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

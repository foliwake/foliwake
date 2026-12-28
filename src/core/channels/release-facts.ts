// The two releases of `channels.changes` with `detail` as facts: what is recorded about each, and what a publication
// of the preview does about code. The local state is read by keys, and no store at all.
import { publicationCode } from '../../publish/publication-code.js';
import type { SiteRefRecord } from '../../publish/records.js';
import { previewBlocks } from '../../operations/publication-blocked.js';
import type { ChannelRelease } from '../../operations/preview-changes.js';
import { type RecordedRelease, recordedRelease } from '../../operations/recorded-release.js';
import type { CredentialedSite } from '../../sites/config.js';
import { type Selections, readSelections } from '../pages/edited.js';
import type { Scrub } from '../scrub.js';
import type { ChangeDetail } from './change-detail-schema.js';

/** A release and the ref that named it when it was read. */
export interface PinnedRelease extends ChannelRelease {
  ref: SiteRefRecord;
}

export interface PinnedPair {
  preview: PinnedRelease;
  live: PinnedRelease | null;
}

type ReleaseFacts = ChangeDetail['releases']['preview'];
type Publication = NonNullable<ChangeDetail['publication']>;

function sourcesOf(recorded: RecordedRelease | null, scrub: Scrub): ReleaseFacts['sources'] {
  if (!recorded?.inputs) return null;
  return Object.entries(recorded.inputs).map(([id, { snapshot, revision }]) => ({
    id,
    snapshot,
    revision: revision === null ? null : scrub(revision),
  }));
}

function factsOf({ id, ref, sr, cr }: PinnedRelease, recorded: RecordedRelease | null, scrub: Scrub): ReleaseFacts {
  return {
    id,
    generation: ref.generation,
    at: ref.committed_at,
    code: sr.code_release,
    htmlContract: cr.html_contract,
    codeRevisions: (recorded?.codeRevisions ?? []).map(scrub),
    sources: sourcesOf(recorded, scrub),
  };
}

const asSnapshots = (selections: Selections) =>
  Object.fromEntries(Object.entries(selections).map(([source, snapshot]) => [source, { snapshot }]));

interface BlockedFrom {
  /** Null: the state database could not be read. */
  recorded: RecordedRelease | null;
  selections: Selections | null;
  code: Pick<Publication, 'code' | 'newCode'>;
}

function blockedOf({ preview, live }: PinnedPair, { recorded, selections, code }: BlockedFrom): Publication['blocked'] {
  if (recorded === null || selections === null) return null;
  const [previewCode, liveCode] = [preview.sr.code_release, live?.sr.code_release ?? null];
  const blocks = previewBlocks({
    preview: { release: preview.id, code: previewCode },
    live: { code: liveCode },
    inputs: recorded.inputs,
    selections: asSnapshots(selections),
    codeCurrent: previewCode === liveCode,
    pendingCode: code.newCode, // pages that go live with new code, or before it, are not bound to live's
  });
  return blocks.map((block) => ({ code: block.code, source: block.evidence.source ?? null }));
}

export interface PairFacts {
  releases: ChangeDetail['releases'];
  sameCode: boolean | null;
  publication: Publication | null;
}

function publicationOf(pair: PinnedPair, from: Omit<BlockedFrom, 'code'>): Publication | null {
  const { preview, live } = pair;
  if (live === null) return null;
  const code = publicationCode(preview.sr, live.sr.code_release);
  const onlyLive = preview.sr.preview_update === 'migration' ? 'removed-by-migration' : 'stay';
  return { ...code, onlyLive, blocked: blockedOf(pair, { ...from, code }) };
}

/** What the server's own state tells of the two releases, read once for an answer. */
export interface LocalFacts {
  /** Null: the state database could not be read, or nothing is live. */
  recorded: { preview: RecordedRelease | null; live: RecordedRelease | null };
  selections: Selections | null;
}

export async function readLocalFacts(site: CredentialedSite, { preview, live }: PinnedPair): Promise<LocalFacts> {
  const recordedOf = ({ sr }: PinnedRelease) => recordedRelease(site.dbPath, sr).catch(() => null);
  const recorded = { preview: await recordedOf(preview), live: live && (await recordedOf(live)) };
  return { recorded, selections: await readSelections(site) };
}

export function pairFacts(pair: PinnedPair, { recorded, selections }: LocalFacts, scrub: Scrub): PairFacts {
  const { preview, live } = pair;
  return {
    releases: {
      preview: factsOf(preview, recorded.preview, scrub),
      live: live && factsOf(live, recorded.live, scrub),
    },
    sameCode: live && preview.sr.code_release === live.sr.code_release,
    publication: publicationOf(pair, { recorded: recorded.preview, selections }),
  };
}

// Scoped "Update preview" sync (speed work package W5).
//
// The worker asks the engine for a scoped update of the requested pages. The
// engine runs the complete discovery, reads the requested pages (plus new
// ones, ones whose listed revision moved, and pages linking to a changed
// path) and merges them into the selected snapshot; anything ineligible
// reads every item and says why. The freshness gate around it is unchanged:
// P1 before, P2 after, and P2 bound to the selected snapshot (binding.ts).
//
// Media evidence is NOT sent (disabled in this package): kept bytes became publishable before P2 + binding had proven
// them. The engine downloads every media reference of a read page.
// mediaEvidence() below only computes what would be attested (benchmarks).
import { imageReferences } from '../sources/plugin-helpers.js';
import type { ScopeReport } from '../sources/scoped.js';
import type { EngineSyncOutcome, SiteEngine } from './engine.js';
import type { FreshnessProof, ListProof } from './store.js';

/** The compact scope summary kept with the command (bounded lists). */
export interface SyncSummary {
  mode: ScopeReport['mode'] | 'unreported';
  fallback: ScopeReport['fallback'];
  /** Scoped attempts that lost the selection compare-and-set, then whether a full sync followed. */
  conflicts: number;
  fullAfterConflict: boolean;
  listed: number;
  read: number;
  /** The requested pages (native IDs); every one of them was read in this Update (never retained). */
  requested: string[];
  readRequested: string[];
  /** Pages read although not requested, with why (at most 50). */
  alsoRead: Array<{ nativeId: string; reasons: string[] }>;
  /** How many pages were retained: kept from the selected snapshot, NOT re-read in this Update. */
  retained: number;
  /** The retained pages (at most 50). */
  retainedIds: string[];
  removed: string[];
  media: ScopeReport['media'] | null;
  affected: ScopeReport['affected'];
}

const LIMIT = 50;

function summaryOf(scope: ScopeReport | undefined, conflicts: number, fullAfterConflict: boolean): SyncSummary {
  if (!scope) return { mode: fullAfterConflict ? 'full' : 'unreported', fallback: null, conflicts, fullAfterConflict, listed: 0, read: 0, requested: [], readRequested: [], alsoRead: [], retained: 0, retainedIds: [], removed: [], media: null, affected: [] };
  return {
    mode: scope.mode,
    fallback: scope.fallback,
    conflicts,
    fullAfterConflict,
    listed: scope.listed,
    read: scope.read.length,
    requested: scope.requested ?? [],
    readRequested: scope.readRequested,
    alsoRead: scope.readNotRequested.slice(0, LIMIT),
    retained: scope.retained.length,
    retainedIds: scope.retained.slice(0, LIMIT),
    removed: scope.removed.slice(0, LIMIT),
    media: scope.media,
    affected: scope.affected.slice(0, LIMIT),
  };
}

/** One line for the command events (no content, no secrets). */
export function describeSync(s: SyncSummary): string {
  const media = s.media ? `; media downloaded ${s.media.downloaded}, kept by evidence ${s.media.reusedEvidence}, kept from the snapshot ${s.media.retained}` : '';
  const fallback = s.fallback ? ` (${s.fallback.code}: ${s.fallback.message})` : '';
  const conflict = s.conflicts ? `; ${s.conflicts} selection conflict(s)${s.fullAfterConflict ? ', then a full sync' : ''}` : '';
  return `${s.mode} sync${fallback}: ${s.listed} listed; requested ${s.requested.length} (read ${s.readRequested.length}); read without being requested ${s.alsoRead.length}; retained ${s.retained} (kept from the selected snapshot, NOT re-read in this Update); ${s.removed.length} no longer listed${media}${conflict}.`;
}

const parseFiles = (raw: string | null | undefined): Array<[string, string, string]> => {
  try {
    const parsed: unknown = JSON.parse(raw ?? 'null');
    return Array.isArray(parsed) ? parsed.filter((e): e is [string, string, string] => Array.isArray(e) && e.length === 3 && e.every((x) => typeof x === 'string')) : [];
  } catch {
    return [];
  }
};

/**
 * Media evidence `{ path, sha256 }` from the P1 article and list proofs,
 * mapped through the selected snapshot's `observed.files` records. Only names
 * that embed the file UUID are used (the connector's `media/<file uuid>.<ext>`),
 * so a path can never stand for another file.
 */
export async function mediaEvidence(engine: Pick<SiteEngine, 'selected' | 'snapshotView'>, sourceId: string, articles: ReadonlyArray<{ uuid: string; lang: string; proof: FreshnessProof }>, lists: Readonly<Record<string, ListProof | null>>): Promise<Array<{ path: string; sha256: string }>> {
  const selected = await engine.selected(sourceId).catch(() => null);
  if (!selected) return [];
  const view = await engine.snapshotView(sourceId, selected.snapshot).catch(() => null);
  if (!view) return [];
  const byNative = new Map(view.manifest.items.map((i) => [i.native_id, i]));
  const out: Array<{ path: string; sha256: string }> = [];
  const add = (nativeId: string, fileUuid: string, role: string | null, sha256: string): void => {
    const item = byNative.get(nativeId);
    if (!item) return;
    for (const [r, uuid, name] of parseFiles(item.observed?.files)) {
      if (uuid !== fileUuid || (role !== null && r !== role) || !name.includes(fileUuid)) continue;
      const resolved = imageReferences(new TextEncoder().encode(`![](${name})`), item.document)[0];
      if (resolved) out.push({ path: resolved.path, sha256 });
    }
  };
  for (const { uuid, lang, proof } of articles) for (const m of proof.inputs?.media ?? []) if (m.file_uuid) add(`${uuid}:${lang}`, m.file_uuid, null, m.sha256);
  for (const [lang, proof] of Object.entries(lists)) {
    for (const m of proof?.members ?? []) if (m.lead_file_uuid && m.lead_media_sha256) add(`${m.uuid}:${lang}`, m.lead_file_uuid, 'lead', m.lead_media_sha256);
  }
  return out;
}

/**
 * The sync of an Update: scoped to `nativeIds`; on a lost selection
 * compare-and-set one scoped retry, then one full sync (which reads every
 * item, so no concurrent change is lost). Bounded: at most three syncs.
 */
export async function updateSync(engine: Pick<SiteEngine, 'sync'>, sourceId: string, nativeIds: string[]): Promise<{ sync: EngineSyncOutcome; summary: SyncSummary }> {
  const scope = { kind: 'items' as const, nativeIds };
  let conflicts = 0;
  let sync = await engine.sync(sourceId, { scope });
  if (!sync.accepted && sync.code === 'SCOPED_BASELINE_CHANGED') {
    conflicts += 1;
    sync = await engine.sync(sourceId, { scope });
  }
  let fullAfterConflict = false;
  if (!sync.accepted && sync.code === 'SCOPED_BASELINE_CHANGED') {
    conflicts += 1;
    fullAfterConflict = true;
    // A full sync with a scope that cannot be honoured would still report; ask for a plain full read.
    sync = await engine.sync(sourceId, {});
  }
  return { sync, summary: summaryOf(sync.scope, conflicts, fullAfterConflict) };
}

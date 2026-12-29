// The publisher's operations on new code waiting in preview (src/publish/pending-code.ts for the
// rules): a content preview built on that code, the read-only review an automatic release checks,
// and the release's check of a live that moved on. They run inside the publisher (its lock, its
// intent) through the steps it hands over, so this module writes nothing by itself.
import type { CodeArtifact } from './code.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { changedPictures, refreshedData } from './migration-data.js';
import type { PublishResult } from './publisher-types.js';
import { CONTENT_ONLY, isPendingCode, liveChangesNotInPreview, problemsOf } from './pending-code.js';
import { type CodeReleaseId, type ContentEntry, type ContentReleaseRecord, PREVIEW_PREFIX, type SiteReleaseId, type SiteReleaseRecord, type TrustedRecords, contentReleaseKey, findEntry, siteReleaseKey } from './records.js';
import { withoutProblems } from './release-problems.js';
import type { PreparedEntry } from './snapshot.js';

/** What an automatic release checks (core code.deploy): the preview against current live, read now. */
export interface MigrationReview {
  preview: SiteReleaseId;
  codeRelease: CodeReleaseId;
  /** Prepared by a migration (every page rebuilt against its code). */
  migration: boolean;
  sourceRevision: string | null;
  liveSiteRelease: SiteReleaseId;
  /** The live release the preview was prepared on (null: not recorded). */
  preparedOn: SiteReleaseId | null;
  /** Pages in the preview. */
  pages: number;
  /** Live pages the preview does not have (they would leave the site). */
  notBuilt: string[];
  /** Preview pages live does not have (they would join it). */
  added: string[];
  /** Pages showing a block the code cannot build (soft checks). */
  problems: Array<{ page: string; problems: string[] }>;
  /** Why the pages and the code do not fit (`CODE: message`); null when they do. */
  contract: string | null;
  /**
   * Per collection, every page whose data the preview read again under the new code instead of keeping its live
   * version (structured-content.md §6.8), sorted and never capped. A person reviews those before a release.
   */
  dataRefreshed: Array<{ collection: string; pages: string[] }>;
  /** Every live page that shows other pictures of the media catalog than live does (media-catalog.md §7.4), sorted. */
  picturesChanged: string[];
}

export interface PendingPreview {
  id: SiteReleaseId;
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
}

interface Live {
  srId: SiteReleaseId;
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
}

/** The publisher's own steps these operations use. */
export interface PendingSteps<L extends Live> {
  readRecord<K extends keyof TrustedRecords>(kind: K, key: string): Promise<TrustedRecords[K]>;
  walkChain(from: SiteReleaseId, stopAt: SiteReleaseId): Promise<{ visited: Array<{ id: SiteReleaseId; record: SiteReleaseRecord }>; reachedStop: boolean }>;
  requireLive(): Promise<L>;
  save(intent: PublishIntent): void;
  /** The code release, verified, refused when this engine or the site's sources cannot use it. */
  checkedArtifact(code: CodeReleaseId): Promise<CodeArtifact>;
  /** As checkedArtifact, plus the reviewed pair against each other; throws PublishError. */
  checkPair(entries: Readonly<Record<string, ContentEntry>>, artifact: CodeArtifact, reviewed?: { sr: SiteReleaseRecord; cr: ContentReleaseRecord }): void;
  prepare(intent: PublishIntent, pageIds: string[], code: CodeReleaseId): Promise<PreparedEntry[]>;
  pageSet(live: L, added: readonly string[], removed: readonly string[]): string[];
  rebuild(intent: PublishIntent, code: CodeReleaseId, change: { added: readonly string[]; removed: readonly string[] }): Promise<PublishResult>;
  /**
   * Uploads the prepared pages and commits `entries` as the preview (kept entries' objects verified). The message of
   * one that landed is what these pages have to say, if anything.
   */
  commitPreview(intent: PublishIntent, prepared: readonly PreparedEntry[], entries: Record<string, ContentEntry>, artifact: CodeArtifact, kept: Array<{ path: string; entry: ContentEntry }>): Promise<PublishResult>;
}

const PENDING_KEPT = 'The new code is still waiting in preview for its release; live is unchanged.';
const LIVE_CHANGED = 'Live changed since this migration was prepared, and a migration never rebases. Prepare it again and review it. Live is unchanged.';
const ids = (cr: ContentReleaseRecord) => new Set(Object.values(cr.entries).map((entry) => entry.page_id));
/** The preview landed: only then its message may say what it holds. */
export const succeeded = (out: PublishResult) => out.state === 'done' || out.state === 'committed';

/** What the result says of pages built on code that waits; `more`: what these pages have to say themselves. */
function builtOnPendingCode(
  code: CodeReleaseId,
  prepared: readonly PreparedEntry[],
  live: Live,
  more: string | null | undefined,
): string {
  const pages = prepared.map((p) => p.entry.page_id);
  const joining = pages.filter((id) => !findEntry(live.cr, id)).sort();
  const notes = [`${prepared.length} page(s) built on the new code ${code}.`, PENDING_KEPT];
  if (joining.length > 0) notes.push(`Not live yet, so they go live with that release: ${joining.join(', ')}.`);
  if (more) notes.push(more);
  return notes.join(' ');
}

/** Why the reviewed pages and their code do not fit (`CODE: message`); null when they do. */
async function contractProblem(steps: Pick<PendingSteps<Live>, 'checkPair' | 'checkedArtifact'>, sr: SiteReleaseRecord, cr: ContentReleaseRecord): Promise<string | null> {
  try {
    steps.checkPair(withoutProblems(cr.entries), await steps.checkedArtifact(sr.code_release), { sr, cr });
    return null;
  } catch (error) {
    if (!(error instanceof PublishError)) throw error;
    return `${error.code}: ${error.message}`;
  }
}

/** Per collection, every page of the preview that shows data read again instead of its live version. */
const dataRefreshedOf = (live: ContentReleaseRecord, cr: ContentReleaseRecord) =>
  refreshedData(Object.values(live.entries), Object.values(cr.entries)).map(({ collection, pages }) => ({ collection, pages }));

/** Every page of the preview with problems, sorted by page. */
function pagesWithProblems(cr: ContentReleaseRecord): MigrationReview['problems'] {
  const found = Object.values(cr.entries).filter((entry) => problemsOf(entry).length > 0);
  return found
    .map((entry) => ({ page: entry.page_id, problems: problemsOf(entry) }))
    .sort((a, b) => a.page.localeCompare(b.page));
}

/** The pages of the preview beside those of live. */
function reviewedPages(live: ContentReleaseRecord, cr: ContentReleaseRecord) {
  const [inPreview, onLive] = [ids(cr), ids(live)];
  return {
    pages: Object.keys(cr.entries).length,
    notBuilt: [...onLive].filter((id) => !inPreview.has(id)).sort(),
    added: [...inPreview].filter((id) => !onLive.has(id)).sort(),
    problems: pagesWithProblems(cr),
    dataRefreshed: dataRefreshedOf(live, cr),
    picturesChanged: changedPictures(Object.values(live.entries), Object.values(cr.entries)),
  };
}

export function pendingPreviewOps<L extends Live>(steps: PendingSteps<L>) {
  const { readRecord } = steps;

  // The content release of the live release the pending preview was prepared on (current live when not recorded).
  async function preparedOnLive(pending: PendingPreview, live: L): Promise<ContentReleaseRecord> {
    const base = pending.sr.live_site_release;
    if (!base || base === live.srId) return live.cr;
    return readRecord('content-release', contentReleaseKey((await readRecord('site-release', siteReleaseKey(base))).content_release));
  }

  function adopt(intent: PublishIntent, pending: PendingPreview): CodeReleaseId {
    intent.preview_mode = 'migration';
    intent.code_release = pending.sr.code_release;
    if (pending.sr.source_revision) intent.source_revision = pending.sr.source_revision;
    return pending.sr.code_release;
  }

  return {
    /** The current preview when it holds new code that is not live (null: it does not). */
    async pendingCodePreview(baseId: SiteReleaseId | null, live: L): Promise<PendingPreview | null> {
      if (baseId === null) return null;
      const sr = await readRecord('site-release', siteReleaseKey(baseId, PREVIEW_PREFIX));
      if (!isPendingCode(sr, live.sr.code_release)) return null;
      return { id: baseId, sr, cr: await readRecord('content-release', contentReleaseKey(sr.content_release, PREVIEW_PREFIX)) };
    },

    // Every page: the pending page set (its additions and removals against the live it was prepared on,
    // applied to current live) rebuilt from the current sources on the pending code, like a new prepare.
    async rebuildPendingCode(intent: PublishIntent, live: L, pending: PendingPreview): Promise<PublishResult> {
      const code = adopt(intent, pending);
      const [inPreview, atBase, atLive] = [ids(pending.cr), ids(await preparedOnLive(pending, live)), ids(live.cr)];
      const added = [...inPreview].filter((id) => !atBase.has(id) && !atLive.has(id)).sort();
      const removed = [...atBase].filter((id) => !inPreview.has(id) && atLive.has(id)).sort();
      intent.pages = steps.pageSet(live, added, removed);
      steps.save(intent);
      const out = await steps.rebuild(intent, code, { added, removed });
      if (succeeded(out)) out.message = `${out.message ?? ''} Rebuilt on the new code ${code}. ${PENDING_KEPT}`.trim();
      return out;
    },

    // Selected pages: built on the pending code into the pending preview; its other pages stay as they
    // are. The preview keeps the live release it was prepared on, so its release checks live since then.
    async updatePendingPages(intent: PublishIntent, live: L, pending: PendingPreview): Promise<PublishResult> {
      const code = adopt(intent, pending);
      // The preview records the live release the waiting code was prepared on (`live_site_release`), not current live.
      if (intent.live_base && pending.sr.live_site_release) intent.live_base = { ...intent.live_base, site_release: pending.sr.live_site_release };
      steps.save(intent);
      const artifact = await steps.checkedArtifact(code);
      const prepared = await steps.prepare(intent, intent.pages, code);
      const selected = new Set(prepared.map((p) => p.entry.page_id));
      const entries: Record<string, ContentEntry> = {};
      const kept: Array<{ path: string; entry: ContentEntry }> = [];
      for (const [entryPath, entry] of Object.entries(pending.cr.entries)) {
        if (selected.has(entry.page_id)) continue;
        entries[entryPath] = entry;
        kept.push({ path: entryPath, entry });
      }
      for (const p of prepared) {
        const owner = entries[p.path];
        if (owner) throw new PublishError('PUBLISH_PATH_TAKEN', `Path ${p.path} is owned by page "${owner.page_id}" in the preview of the new code; page "${p.entry.page_id}" cannot take it. Move one of them first.`);
        entries[p.path] = p.entry;
      }
      steps.checkPair(withoutProblems(entries), artifact);
      const out = await steps.commitPreview(intent, prepared, entries, artifact, kept);
      if (succeeded(out)) out.message = builtOnPendingCode(code, prepared, live, out.message);
      return out;
    },

    /** What an automatic release checks before it commits a prepared migration (core code.deploy). */
    async reviewMigration(preview: SiteReleaseId): Promise<MigrationReview> {
      const live = await steps.requireLive();
      const sr = await readRecord('site-release', siteReleaseKey(preview, PREVIEW_PREFIX));
      const cr = await readRecord('content-release', contentReleaseKey(sr.content_release, PREVIEW_PREFIX));
      const contract = await contractProblem(steps, sr, cr);
      return {
        preview,
        codeRelease: sr.code_release,
        migration: sr.preview_update === 'migration',
        sourceRevision: sr.source_revision ?? null,
        liveSiteRelease: live.srId,
        preparedOn: sr.live_site_release ?? null,
        contract,
        ...reviewedPages(live.cr, cr),
      };
    },

    // Live moved on since the migration was prepared. A migration never rebases, so it goes live only
    // when nothing is lost: live changed by content publications alone (same code), and the preview
    // already holds every page as live has it now (same source at the same path; pending-code.ts),
    // e.g. a page published on live code while its update was built on the new code in the preview.
    async refuseLiveChangesNotInPreview(sr: SiteReleaseRecord, cr: ContentReleaseRecord, live: L): Promise<void> {
      const base = sr.live_site_release;
      if (!base) throw new PublishError('PUBLISH_SUPERSEDED', LIVE_CHANGED);
      const chain = await steps.walkChain(live.srId, base);
      if (!chain.reachedStop || !chain.visited.every((item) => CONTENT_ONLY.has(item.record.operation.kind))) throw new PublishError('PUBLISH_SUPERSEDED', LIVE_CHANGED);
      const baseSr = await readRecord('site-release', siteReleaseKey(base));
      checkBase(baseSr, sr, live.sr);
      const missing = liveChangesNotInPreview(await readRecord('content-release', contentReleaseKey(baseSr.content_release)), live.cr, cr);
      if (missing.length > 0) throw new PublishError('PUBLISH_SUPERSEDED', `Live changed since this migration was prepared and the preview does not hold those changes: ${missing.join(', ')}. ${LIVE_CHANGED}`);
    },
  };
}

function checkBase(base: SiteReleaseRecord, preview: SiteReleaseRecord, live: SiteReleaseRecord) {
  const current = live.redirects?.digest;
  if (base.redirects?.digest !== current && preview.redirects?.digest !== current) {
    throw new PublishError('PUBLISH_SUPERSEDED', LIVE_CHANGED);
  }
  if (base.code_release !== live.code_release) throw new PublishError('PUBLISH_SUPERSEDED', LIVE_CHANGED);
}

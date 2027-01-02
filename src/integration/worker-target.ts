// The review target of an update-preview command, moved from worker.ts (§10): the requested pages and the related
// pages of the committed preview release, pinned in an immutable target; and the reconciliation of a resumed preview.
import { type ContentEntry, type PagesById, entryDigest, findEntry, pagesById } from '../publish/records.js';
import { hexOf } from '../shared/canonical.js';
import { BindingMismatch, BindingUnmappable, bindArticle } from './binding.js';
import { FreshnessError } from './freshness.js';
import {
  type ChannelRelease,
  type PreviewRelease,
  asLiveEntry,
  readChannel,
  readPreviewBody,
  readPreviewRelease,
} from './release.js';
import type { SyncSummary } from './scoped-update.js';
import {
  type CommandRow,
  type FreshnessProof,
  type ListProof,
  type RelatedPage,
  type RelatedProof,
  type ReviewTarget,
  type TargetPage,
  newId,
} from './store.js';
import type { ConnectionRuntime } from './worker.js';
import { type CommandSteps, type OperationSteps, type WorkerClock, COMMITTED, CommandFailure } from './worker-steps.js';

// The review page of Drupal shows one body and its command names one digest: of a page with closed blocks an editor
// would approve only what everybody sees.
function refuseClosedBlocks({ page_id: pageId, full }: Pick<ContentEntry, 'page_id' | 'full'>): void {
  if (full === undefined) return;
  throw new CommandFailure(
    'PREVIEW_FAILED',
    `Page ${pageId} has blocks with \`{access=…}\`, and a review in Drupal cannot show both versions of it. Review ` +
      'and publish it in the Foliwake dashboard. Nothing was published.',
  );
}

/** The list proofs of an update, per language (proof null: not verifiable, with the reason). */
export type ListResults = Record<string, { proof: ListProof | null; reason: string | null }>;

export function finishTargetStep(core: Pick<WorkerClock, 'at'> & Pick<CommandSteps, 'set'>) {
  const { at, set } = core;

  async function finishTarget(
    rt: ConnectionRuntime,
    cmd: CommandRow,
    previewRelease: string,
    sources: Record<string, string>,
  ): Promise<void> {
    const saved = cmd.result as {
      snapshot: string;
      proofs: Array<{ uuid: string; lang: string; proof: FreshnessProof }>;
      lists?: Record<string, { proof: ListProof | null; reason: string | null }>;
      mapped: Array<{ uuid: string; lang: string; pageId: string; path: string }>;
      sourcePages?: Array<{ pageId: string; nativeId: string }>;
      sync?: SyncSummary | null;
    };
    const release = await readPreviewRelease(rt.engine.store, previewRelease);
    const live = await readChannel(rt.engine.store, 'live');
    const media = new Set<string>();
    const entryByPage = pagesById(release.cr);
    const pages: TargetPage[] = [];
    for (const page of saved.mapped) {
      const found = entryByPage.get(page.pageId);
      if (!found)
        throw new CommandFailure(
          'PREVIEW_FAILED',
          `Page ${page.pageId} is missing from preview release ${previewRelease} (it may have errors). Check the source diagnostics, then Update preview again.`,
        );
      refuseClosedBlocks(found.entry);
      const body = await readPreviewBody(rt.engine.store, found.entry.body);
      void body; // read and digest-checked: bodySha256 names exactly these bytes
      for (const key of found.entry.media) media.add(key);
      const proof = saved.proofs.find((p) => p.uuid === page.uuid && p.lang === page.lang)?.proof ?? null;
      pages.push({
        uuid: page.uuid,
        lang: page.lang,
        nid: proof?.nid ?? null,
        pageId: page.pageId,
        path: found.path,
        bodySha256: hexOf(found.entry.body),
      });
    }
    const requested = new Set(pages.map((p) => p.pageId));
    const related = await relatedPages(rt, saved, release, live, entryByPage, requested, media);
    const target: ReviewTarget = {
      targetId: newId('rt'),
      connectionId: rt.config.id,
      site: rt.engine.siteId,
      previewRelease,
      sources,
      codeRelease: release.sr.code_release,
      pages,
      related,
      freshness: saved.proofs,
      media: [...media].sort(),
      createdAt: at().toISOString(),
      commandId: cmd.commandId,
    };
    rt.store.insertTarget(target);
    set(rt, cmd, 'preview-ready', 'preview-ready', {
      reviewTargetId: target.targetId,
      result: { reviewTarget: target.targetId, previewRelease, sync: saved.sync ?? null },
    });
  }

  return finishTarget;
}

// §10 related: other pages the preview prepared from this source whose output differs from live.
async function relatedPages(
  rt: ConnectionRuntime,
  saved: { snapshot: string; lists?: ListResults; sourcePages?: Array<{ pageId: string; nativeId: string }> },
  release: PreviewRelease,
  live: ChannelRelease | null,
  entryByPage: PagesById,
  requested: Set<string>,
  media: Set<string>,
): Promise<RelatedPage[]> {
  const native = new Map((saved.sourcePages ?? []).map((p) => [p.pageId, p.nativeId]));
  // W5 F1: a page the Update's sync did not read (kept from the previous snapshot) is never a verified related page.
  const notReread = new Set((await rt.engine.notReread(rt.config.sourceId, saved.snapshot)).map((p) => p.page_id));
  const related: RelatedPage[] = [];
  for (const [pageId, nativeId] of native) {
    if (requested.has(pageId)) continue;
    const found = entryByPage.get(pageId);
    if (!found) continue;
    const onLive = live ? findEntry(live.cr, pageId) : null;
    const same =
      live &&
      onLive &&
      onLive.path === found.path &&
      entryDigest(onLive.entry, live.cr.html_contract) ===
        entryDigest(asLiveEntry(found.entry), release.cr.html_contract);
    if (same) continue;
    refuseClosedBlocks(found.entry);
    for (const key of found.entry.media) media.add(key);
    const verified = notReread.has(pageId)
      ? {
          proof: null,
          reason:
            'this Update did not read it again (a scoped update kept it from the previous snapshot); Update that page itself to publish it',
        }
      : await relatedProof(rt, saved, nativeId);
    related.push({
      pageId,
      path: found.path,
      reason: nativeId.startsWith('list:') ? 'list' : onLive ? 'source-changed' : 'new',
      nativeId,
      bodySha256: hexOf(found.entry.body),
      proof: verified.proof,
      notVerifiable: verified.reason,
    });
  }
  related.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return related;
}

// §10: the freshness proof of one related page, captured at Update and bound to the
// snapshot like a requested page's; anything else leaves it not verifiable (never selectable).
async function relatedProof(
  rt: ConnectionRuntime,
  saved: { snapshot: string; lists?: Record<string, { proof: ListProof | null; reason: string | null }> },
  nativeId: string,
): Promise<{ proof: RelatedProof | null; reason: string | null }> {
  const list = /^list:([a-z0-9-]+)$/.exec(nativeId);
  if (list) {
    const lang = list[1] as string;
    const entry = saved.lists?.[lang];
    if (!entry)
      return {
        proof: null,
        reason: `no list proof was captured for ${lang} (only the languages of the requested pages are covered)`,
      };
    return entry.proof
      ? { proof: { kind: 'list', lang, proof: entry.proof }, reason: null }
      : { proof: null, reason: entry.reason };
  }
  const article = /^([0-9a-f-]{36}):([a-z0-9-]+)$/.exec(nativeId);
  if (!article) return { proof: null, reason: 'its source cannot produce a freshness proof' };
  const page = { uuid: article[1] as string, lang: article[2] as string };
  try {
    const proof = await rt.freshness(page);
    if (!proof.eligible || proof.pending_draft)
      return {
        proof: null,
        reason: proof.pending_draft
          ? 'it has a pending draft in Drupal'
          : 'it is not an eligible published article in Drupal',
      };
    await bindArticle(await rt.engine.snapshotView(rt.config.sourceId, saved.snapshot), proof);
    return { proof: { kind: 'article', uuid: page.uuid, lang: page.lang, proof }, reason: null };
  } catch (error) {
    if (error instanceof FreshnessError || error instanceof BindingMismatch || error instanceof BindingUnmappable)
      return { proof: null, reason: error.message };
    throw error;
  }
}

export function reconcilePreviewStep(
  core: Pick<OperationSteps, 'settledOperation'> & { finishTarget: ReturnType<typeof finishTargetStep> },
) {
  const { settledOperation, finishTarget } = core;

  async function reconcilePreview(rt: ConnectionRuntime, cmd: CommandRow): Promise<void> {
    const op = await settledOperation(rt, cmd);
    if (!op) return;
    if (COMMITTED.has(op.state) && op.siteRelease) {
      const sources = Object.fromEntries(Object.entries(op.inputs ?? {}).map(([k, v]) => [k, v.snapshot]));
      const saved = cmd.result as { snapshot?: string } | null;
      if (saved?.snapshot && sources[rt.config.sourceId] !== saved.snapshot)
        throw new CommandFailure(
          'SOURCE_CHANGED_DURING_UPDATE',
          'The recovered preview was built from another snapshot than the one checked for freshness. Update preview again.',
        );
      return finishTarget(rt, cmd, op.siteRelease, sources);
    }
    throw new CommandFailure(
      op.code ?? 'PREVIEW_FAILED',
      `The preview operation ${op.operationId} ended in state ${op.state}${op.message ? `: ${op.message}` : ''}. Update preview again.`,
    );
  }

  return reconcilePreview;
}

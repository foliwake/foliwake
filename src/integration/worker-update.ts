// The update-preview command of the integration worker, moved from worker.ts: freshness P1 →
// scoped sync → P2 bound to the synced snapshot → preview of the selected snapshot (worker-target.ts builds the
// immutable review target from it).
import type { ContentOperationOutcome } from '../operations/content-operation.js';
import type { PrecommitCheck } from '../publish/index.js';
import { phase } from '../observability/timings.js';
import type { SiteEngine } from './engine.js';
import { BindingMismatch, BindingUnmappable, bindArticle, bindList } from './binding.js';
import { FreshnessError, RECOVERY, sameListProof, sameProof } from './freshness.js';
import { type SyncSummary, describeSync, updateSync } from './scoped-update.js';
import type { CommandRow, FreshnessProof, ListProof } from './store.js';
import type { ConnectionRuntime } from './worker.js';
import {
  type CommandSteps,
  type OperationSteps,
  type WorkerClock,
  CommandFailure,
  gateActive,
  listProofs,
  proofs,
} from './worker-steps.js';
import { type ListResults, finishTargetStep, reconcilePreviewStep } from './worker-target.js';

type PageProofs = Array<{ uuid: string; lang: string; proof: FreshnessProof }>;

/** What the update-preview steps read from the worker. */
export type UpdateCore = WorkerClock &
  Pick<CommandSteps, 'set' | 'deferReconcile'> &
  Pick<OperationSteps, 'checkDeadline' | 'associating' | 'settledOperation'>;

export function updateSteps(core: UpdateCore) {
  const finishTarget = finishTargetStep(core);
  const reconcilePreview = reconcilePreviewStep({ ...core, finishTarget });
  const syncChecked = syncCheckedStep(core);
  const runUpdate = runUpdateStep({ ...core, finishTarget, reconcilePreview, syncChecked });
  return { runUpdate };
}

type RunUpdateCore = UpdateCore & {
  finishTarget: ReturnType<typeof finishTargetStep>;
  reconcilePreview: ReturnType<typeof reconcilePreviewStep>;
  syncChecked: ReturnType<typeof syncCheckedStep>;
};

function runUpdateStep(core: RunUpdateCore) {
  const { at, set, checkDeadline, associating, deferReconcile, finishTarget, reconcilePreview, syncChecked } = core;

  async function runUpdate(rt: ConnectionRuntime, cmd: CommandRow): Promise<void> {
    if (cmd.intentId) return reconcilePreview(rt, cmd);
    gateActive(rt);
    cmd = set(rt, cmd, 'syncing', 'freshness-before-sync');
    const checked = await syncChecked(rt, cmd);
    cmd = checked.cmd;
    const { p2, lists, synced, syncSummary } = checked;
    const selected = await rt.engine.selected(rt.config.sourceId);
    if (!selected || selected.snapshot !== synced) {
      throw new CommandFailure(
        'SOURCE_CHANGED_DURING_UPDATE',
        `Another sync selected a different snapshot of source "${rt.config.sourceId}" meanwhile. Update preview again. The preview was not changed.`,
      );
    }
    const mapped = mappedPages(rt, cmd, selected);
    // Durable before the preview starts: a resumed command rebuilds its target from these.
    cmd = set(rt, cmd, 'preparing-preview', 'preview', {
      result: {
        snapshot: selected.snapshot,
        proofs: p2,
        lists,
        mapped,
        sourcePages: selected.items.map((i) => ({ pageId: i.page_id, nativeId: i.native_id })),
        sync: syncSummary,
      },
    });
    const precommit: PrecommitCheck = (ctx) => {
      rt.store.associateIntent(cmd.commandId, ctx.operationId, at());
    };
    checkDeadline(rt, cmd);
    let outcome: ContentOperationOutcome;
    try {
      outcome = await phase('preview', () =>
        rt.engine.preview({
          pages: [...new Set(selected.items.map((i) => i.page_id))],
          requestedBy: `integration:${rt.config.id}:${cmd.actor.uid}`,
          precommit,
          precommitTimeoutMs: rt.config.precommitTimeoutMs,
          onProgress: associating(rt, cmd),
        }),
      );
    } catch (error) {
      if (rt.store.getCommand(cmd.commandId)?.intentId)
        return reconcilePreview(rt, rt.store.getCommand(cmd.commandId) as CommandRow);
      throw error;
    }
    cmd = rt.store.getCommand(cmd.commandId) as CommandRow;
    const result = outcome.result;
    if (result.state === 'commit_unknown')
      return deferReconcile(rt, cmd, 'The preview commit outcome is unknown; reconciling with the publisher recovery.');
    if ((result.state !== 'committed' && result.state !== 'done') || !result.siteRelease) {
      throw new CommandFailure(
        result.code ?? 'PREVIEW_FAILED',
        result.message ?? `The preview ended in state ${result.state}.`,
      );
    }
    if (outcome.inputs[rt.config.sourceId]?.snapshot !== selected.snapshot) {
      throw new CommandFailure(
        'SOURCE_CHANGED_DURING_UPDATE',
        `The preview was built from another snapshot of "${rt.config.sourceId}" than the one checked for freshness. Update preview again.`,
      );
    }
    await phase('target.finish', () =>
      finishTarget(
        rt,
        cmd,
        result.siteRelease as string,
        Object.fromEntries(Object.entries(outcome.inputs).map(([k, v]) => [k, v.snapshot])),
      ),
    );
  }

  return runUpdate;
}

// The requested pages with their page IDs and paths in the selected snapshot.
function mappedPages(
  rt: ConnectionRuntime,
  cmd: CommandRow,
  selected: NonNullable<Awaited<ReturnType<SiteEngine['selected']>>>,
): Array<{ uuid: string; lang: string; pageId: string; path: string }> {
  const byNative = new Map(selected.items.map((item) => [item.native_id, item]));
  const mapped = cmd.pages.map((page) => {
    const item = byNative.get(`${page.uuid}:${page.lang}`);
    if (!item)
      throw new CommandFailure(
        'PAGE_NOT_IN_SOURCE',
        `Node ${page.uuid} (${page.lang}) is not in the synced source "${rt.config.sourceId}" (not a published article in a configured language?). The preview was not changed.`,
      );
    return { ...page, pageId: item.page_id, path: item.path };
  });
  return mapped;
}

// One sync of the configured source between two freshness captures (P1, P2), retried once on a mismatch.
function syncCheckedStep(core: Pick<UpdateCore, 'set' | 'checkDeadline'>) {
  const { set, checkDeadline } = core;

  async function syncChecked(
    rt: ConnectionRuntime,
    cmd: CommandRow,
  ): Promise<{
    cmd: CommandRow;
    p2: PageProofs;
    lists: ListResults;
    synced: string | null;
    syncSummary: SyncSummary | null;
  }> {
    let p2: Array<{ uuid: string; lang: string; proof: FreshnessProof }> = [];
    let lists: Record<string, { proof: ListProof | null; reason: string | null }> = {};
    let synced: string | null = null;
    let syncSummary: SyncSummary | null = null;
    for (let attempt = 1; ; attempt += 1) {
      const [p1, l1] = await phase(
        'freshness.before',
        async () => [await proofs(rt, cmd), await listProofs(rt, cmd)] as const,
      );
      assertEligible(p1);
      cmd = set(rt, cmd, 'syncing', `sync ${rt.config.sourceId} (attempt ${attempt})`);
      checkDeadline(rt, cmd);
      // W5: scoped to the requested pages, merged into the selected snapshot (or a full read, with the reason).
      // The requested languages' lists join the scope when their proof was captured: they are read and bound (bindList)
      // below.
      const scopeIds = [
        ...cmd.pages.map((p) => `${p.uuid}:${p.lang}`),
        ...Object.keys(l1)
          .filter((lang) => l1[lang])
          .map((lang) => `list:${lang}`),
      ];
      const { sync, summary } = await phase('sync', () => updateSync(rt.engine, rt.config.sourceId, scopeIds));
      syncSummary = summary;
      cmd = set(rt, cmd, 'syncing', 'sync-scope', {}, describeSync(summary));
      if (!sync.accepted)
        throw new CommandFailure(
          'SOURCE_SYNC_FAILED',
          `The sync of source "${rt.config.sourceId}" was not accepted (${sync.code ?? sync.status}): ${sync.message} The preview was not changed.`,
        );
      synced = sync.snapshot;
      cmd = set(rt, cmd, 'syncing', 'freshness-after-sync');
      const [p2Now, l2] = await phase(
        'freshness.after',
        async () => [await proofs(rt, cmd), await listProofs(rt, cmd)] as const,
      );
      p2 = p2Now;
      let changed = !p1.every((a, i) => sameProof(a.proof, p2[i].proof))
        ? 'Drupal content changed while it was being read'
        : null;
      // §1: P2 must be the inputs the snapshot actually consumed (A→B→A during the sync is caught here).
      if (!changed) {
        cmd = set(rt, cmd, 'syncing', 'binding proofs to the snapshot');
        const view = await phase('binding.snapshot', () =>
          rt.engine.snapshotView(rt.config.sourceId, synced as string),
        );
        changed = await articlesChanged(view, p2);
        if (!changed) {
          lists = await boundLists(view, l1, l2);
        }
      }
      if (!changed) break;
      if (attempt >= 2)
        throw new CommandFailure(
          'SOURCE_CHANGED_DURING_UPDATE',
          `${changed} (twice). Wait for the edits to finish, then Update preview again. The preview was not changed.`,
        );
    }
    return { cmd, p2, lists, synced, syncSummary };
  }

  return syncChecked;
}

// P1: every requested page has a published revision and no newer draft.
function assertEligible(p1: PageProofs): void {
  for (const { uuid, lang, proof } of p1) {
    if (!proof.eligible)
      throw new CommandFailure(
        'NOT_ELIGIBLE',
        `Node ${uuid} (${lang}) has no published ${lang} article revision in Drupal. Publish it in Drupal first, then Update preview.`,
      );
    if (proof.pending_draft)
      throw new FreshnessError(
        'PENDING_DRAFT',
        `Node ${uuid} (${lang}) has a newer unpublished revision (${proof.latest_revision}) than its published revision (${proof.default_revision}). ${RECOVERY.PENDING_DRAFT}`,
      );
  }
}

// §1: P2 bound to the snapshot the sync selected; a mismatch is the reason to retry (null: bound).
async function articlesChanged(view: Parameters<typeof bindArticle>[0], p2: PageProofs): Promise<string | null> {
  try {
    for (const { proof } of p2) await bindArticle(view, proof);
  } catch (error) {
    if (error instanceof BindingUnmappable)
      throw new FreshnessError(
        'CANNOT_VERIFY',
        `${error.message}. The proof cannot be bound to the synced content, so nothing is assumed. ${RECOVERY.CANNOT_VERIFY}`,
      );
    if (!(error instanceof BindingMismatch)) throw error;
    return `The synced content is not what Drupal reports now (${error.message})`;
  }
  return null;
}

// §10: each requested language's list, bound to the synced snapshot when its two proofs agree.
async function boundLists(
  view: Parameters<typeof bindList>[0],
  l1: Record<string, ListProof | null>,
  l2: Record<string, ListProof | null>,
): Promise<ListResults> {
  const lists: ListResults = {};
  for (const lang of Object.keys(l2)) {
    const a = l1[lang] ?? null;
    const b = l2[lang] ?? null;
    if (!a || !b) lists[lang] = { proof: null, reason: 'the Drupal list freshness endpoint gave no proof' };
    else if (!sameListProof(a, b))
      lists[lang] = { proof: null, reason: 'the article list changed in Drupal during the update' };
    else {
      try {
        await bindList(view, b);
        lists[lang] = { proof: b, reason: null };
      } catch (error) {
        if (!(error instanceof BindingMismatch || error instanceof BindingUnmappable)) throw error;
        lists[lang] = { proof: null, reason: error.message };
      }
    }
  }
  return lists;
}

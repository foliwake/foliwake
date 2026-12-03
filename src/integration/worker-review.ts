// The review commands' checks in the integration worker, moved from worker.ts (§11): the review record of a
// publication, the live state and the re-confirm verdict, the pre-publish gate and the confirm-review command.
import { entryDigest, findEntry } from '../publish/records.js';
import { hexOf } from '../shared/canonical.js';
import { checkFreshness, checkRelated } from './freshness.js';
import { asLiveEntry, readChannel, readPreviewRelease } from './release.js';
import {
  type CommandRow,
  type CommandState,
  type LivePage,
  type ReviewLiveState,
  type ReviewRecord,
  type ReviewTarget,
  newId,
} from './store.js';
import type { ConnectionRuntime } from './worker.js';
import { type CommandSteps, type WorkerClock, CommandFailure, Deferred, gateActive } from './worker-steps.js';

/** What the review steps read from the worker. */
export type ReviewCore = Pick<WorkerClock, 'ms'> & Pick<CommandSteps, 'set'>;

// The review record of a publication, the "already published" outcome and the gate before the commit.
export function reviewSteps(core: ReviewCore) {
  const { ms, set } = core;

  function reviewOf(
    rt: ConnectionRuntime,
    cmd: CommandRow,
  ): { target: ReviewTarget; expiresAt: number; record: ReviewRecord } {
    if (cmd.confirmCommandId && !cmd.reviewRecordId) {
      // The confirmation was submitted together with this publication; FIFO per connection runs it first.
      const confirm = rt.store.getCommand(cmd.confirmCommandId);
      if (!confirm || confirm.connectionId !== rt.config.id || confirm.kind !== 'confirm-review')
        throw new CommandFailure(
          'REVIEW_NOT_FOUND',
          'The confirmation this publication refers to does not exist for this connection. Confirm the review again.',
        );
      if (confirm.state === 'failed')
        throw new CommandFailure(
          confirm.errorCode ?? 'CONFIRM_FAILED',
          `The confirmation ${confirm.commandId} failed, so nothing was published: ${confirm.errorMessage ?? 'no reason recorded'}`,
        );
      const recordId = typeof confirm.result?.reviewRecord === 'string' ? confirm.result.reviewRecord : null;
      if (confirm.state !== 'succeeded' || !recordId)
        throw new Deferred(`waiting for confirmation ${confirm.commandId}`);
      cmd = set(rt, cmd, cmd.state, cmd.stage, { reviewRecordId: recordId });
    }
    const record = cmd.reviewRecordId ? rt.store.getRecord(cmd.reviewRecordId) : null;
    if (!record || record.connectionId !== rt.config.id)
      throw new CommandFailure(
        'REVIEW_NOT_FOUND',
        'The review record of this publication does not exist for this connection. Review the preview again.',
      );
    const target = rt.store.getTarget(record.targetId);
    if (!target)
      throw new CommandFailure(
        'REVIEW_NOT_FOUND',
        `Review target ${record.targetId} does not exist. Update preview and review again.`,
      );
    return { target, expiresAt: Date.parse(record.expiresAt), record };
  }

  function alreadyPublished(
    rt: ConnectionRuntime,
    cmd: CommandRow,
    liveRelease: string | null,
    generation: number | null,
    operationId: string | null = null,
  ): void {
    set(
      rt,
      cmd,
      'succeeded',
      'already-published',
      { result: { outcome: 'already-published', operationId, liveRelease, generation, refresh: null } },
      'Already published: this exact version is live; nothing changed.',
    );
  }

  async function gate(
    rt: ConnectionRuntime,
    cmd: CommandRow,
    review: { target: ReviewTarget; expiresAt: number },
  ): Promise<void> {
    if (ms() >= review.expiresAt)
      throw new CommandFailure(
        'REVIEW_EXPIRED',
        'The review confirmation expired before the publication could commit. Open the preview and confirm it again; nothing was published.',
      );
    gateActive(rt);
    await checkFreshness(rt.freshness, review.target.freshness, cmd.pages);
    await checkRelated(rt.freshness, review.target, cmd.relatedPages);
  }

  return { reviewOf, alreadyPublished, gate };
}

export type ReviewSteps = ReturnType<typeof reviewSteps>;

// ---------------------------------------------------------------- re-confirm / live state (§11)

// The live state of `pageIds`: path, body sha256 and full entry identity of each page's live
// entry (null: not live), and the live code release.
export async function liveState(
  rt: ConnectionRuntime,
  pageIds: readonly string[],
): Promise<ReviewLiveState & { generation: number | null }> {
  const live = await readChannel(rt.engine.store, 'live');
  const pages: Record<string, LivePage> = {};
  for (const id of pageIds) {
    const found = live ? findEntry(live.cr, id) : null;
    pages[id] =
      found && live
        ? {
            path: found.path,
            bodySha256: hexOf(found.entry.body),
            entry: entryDigest(found.entry, live.cr.html_contract),
          }
        : null;
  }
  return {
    v: 2,
    release: live?.siteRelease ?? null,
    codeRelease: live?.sr.code_release ?? null,
    generation: live?.generation ?? null,
    pages,
  };
}

// What the review would publish for each page: the target's entry (its preview release entry, with
// its media keys in live form) at the target's path. Read from the immutable preview release.
async function targetEntries(
  rt: ConnectionRuntime,
  target: ReviewTarget,
  pageIds: readonly string[],
): Promise<Record<string, NonNullable<LivePage>>> {
  const release = await readPreviewRelease(rt.engine.store, target.previewRelease);
  const out: Record<string, NonNullable<LivePage>> = {};
  for (const id of pageIds) {
    const found = findEntry(release.cr, id);
    if (!found || (!target.pages.some((p) => p.pageId === id) && !target.related.some((r) => r.pageId === id)))
      throw new CommandFailure('PAGE_NOT_IN_TARGET', `Page ${id} is not part of review target ${target.targetId}.`);
    out[id] = {
      path: found.path,
      bodySha256: hexOf(found.entry.body),
      entry: entryDigest(asLiveEntry(found.entry), release.cr.html_contract),
    };
  }
  return out;
}

const samePage = (a: LivePage | undefined, b: LivePage | undefined): boolean => {
  if (!a || !b) return !a && !b;
  return a.path === b.path && a.entry === b.entry;
};

/**
 * §11 re-confirm rule, at publish start and in the precommit check. Page identity is the full
 * published entry (entryDigest: page_id, body, metadata, media, HTML contract) plus its path.
 * - every selected page already live with exactly the target entry AND live runs the code release
 *   the target was reviewed with → `already` (a safe no-op);
 * - any selected page live with an entry that is neither the one recorded at confirm nor the
 *   target's → LIVE_CHANGED (someone published or rolled back by another path; publishing now
 *   would hide that change);
 * - otherwise the publication proceeds with ALL selected pages (pages already equal to the target
 *   are rewritten with identical entries; the publisher's selection semantics are unchanged). When
 *   the entries are live but the live code differs, that is not "the exact reviewed version": the
 *   publication proceeds and the publisher's reviewed-code guard refuses it (PUBLISH_CODE_CHANGED).
 */
export async function liveVerdict(
  rt: ConnectionRuntime,
  review: { target: ReviewTarget; record: ReviewRecord },
  pageIds: readonly string[],
  state: CommandState,
): Promise<{ already: boolean; release: string | null; generation: number | null }> {
  const recorded = review.record.live;
  if (!recorded || recorded.v !== 2)
    throw new CommandFailure(
      'REVIEW_EXPIRED',
      'This review confirmation was made before Foliwake recorded the full live state at confirmation. Open the preview and confirm it again; nothing was published.',
      state,
    );
  const current = await liveState(rt, pageIds);
  const expected = await targetEntries(rt, review.target, pageIds);
  let already = current.codeRelease === review.target.codeRelease;
  for (const id of pageIds) {
    const want = expected[id] as NonNullable<LivePage>;
    if (samePage(current.pages[id], want)) continue;
    already = false;
    if (!(id in recorded.pages))
      throw new CommandFailure(
        'LIVE_CHANGED',
        `Page ${want.path}: its live state was not recorded when the review was confirmed. Confirm the review again; nothing was published.`,
        state,
      );
    if (!samePage(current.pages[id], recorded.pages[id])) {
      const now = current.pages[id];
      throw new CommandFailure(
        'LIVE_CHANGED',
        `Page ${want.path}: the live website changed since the review was confirmed (it is now ${now ? `another version at ${now.path}${now.bodySha256 === want.bodySha256 ? ' (same body, other metadata or media)' : ''}` : 'not published'}; neither the version live at confirmation nor the reviewed version). Someone published or rolled back this page by another path. Nothing was published; open the website status, Update preview and review again.`,
        state,
      );
    }
  }
  return { already, release: current.release, generation: current.generation };
}

// ---------------------------------------------------------------- confirm-review

export function confirmSteps(core: Pick<WorkerClock, 'at'> & Pick<CommandSteps, 'set'>) {
  const { at, set } = core;

  // POST /reviews/{targetId}/confirm returns at once; the pins and the freshness are checked here,
  // never in an HTTP handler (no engine request waits for Drupal).
  async function runConfirm(rt: ConnectionRuntime, cmd: CommandRow): Promise<void> {
    cmd = set(rt, cmd, 'validating-review', 'validating-review');
    const target = cmd.reviewTargetId ? rt.store.getTarget(cmd.reviewTargetId) : null;
    if (!target || target.connectionId !== rt.config.id)
      throw new CommandFailure('NOT_FOUND', 'Unknown review target for this connection.');
    gateActive(rt);
    // The target's pins must still be current: its preview, the selected snapshots and the live code.
    const preview = await readChannel(rt.engine.store, 'preview');
    if (preview?.siteRelease !== target.previewRelease)
      throw new CommandFailure(
        'PREVIEW_CHANGED',
        `The shared preview changed since target ${target.targetId} was prepared (now ${preview?.siteRelease ?? 'none'}). Update preview and review again.`,
      );
    for (const [source, snapshot] of Object.entries(target.sources)) {
      const selected = await rt.engine.selected(source);
      if ((selected?.snapshot ?? null) !== snapshot)
        throw new CommandFailure(
          'SOURCE_SELECTION_CHANGED',
          `Source "${source}" was synced again since target ${target.targetId} was prepared. Update preview and review again.`,
        );
    }
    const live = await readChannel(rt.engine.store, 'live');
    if (live && live.sr.code_release !== target.codeRelease)
      throw new CommandFailure(
        'CODE_CHANGED',
        `Live code changed since target ${target.targetId} was prepared. Update preview and review again.`,
      );
    await checkFreshness(rt.freshness, target.freshness, cmd.pages);
    await checkRelated(rt.freshness, target, cmd.relatedPages);
    // §11 re-confirm: the live state of every page this review could publish, as it is now.
    const { generation: _generation, ...liveAtConfirm } = await liveState(rt, [
      ...target.pages.map((p) => p.pageId),
      ...target.related.filter((r) => r.proof !== null).map((r) => r.pageId),
    ]);
    const confirmedAt = at();
    const stored = rt.store.insertRecord(
      {
        recordId: newId('rr'),
        targetId: target.targetId,
        connectionId: rt.config.id,
        actor: cmd.actor,
        confirmedAt: confirmedAt.toISOString(),
        expiresAt: new Date(confirmedAt.getTime() + rt.config.receiptTtlSeconds * 1000).toISOString(),
        live: liveAtConfirm,
      },
      `confirm:${cmd.commandId}`, // one record per logical confirmation, also when resumed
      cmd.requestHash,
    );
    set(
      rt,
      cmd,
      'succeeded',
      'confirmed',
      { reviewRecordId: stored.record.recordId, result: { reviewRecord: stored.record.recordId } },
      'Review confirmed.',
    );
  }

  return { runConfirm };
}

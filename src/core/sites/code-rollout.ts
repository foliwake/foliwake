// What `sites.status` says about new code on its way to live:
// the code waiting in preview with every page rebuilt against it, the newest attempt to prepare one
// (a failed one included), and the release one step back from live. That step is offered only when
// live is not itself a rollback, read from the live site release (durable, whichever state database
// made it): one step back from a rollback would be the release just rolled back, a roll forward.
// Going elsewhere then needs an explicitly named release.
import type { PreviewVersion, PublisherStatus } from '../../publish/index.js';
import type { Scrub } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import type { CodeDeploy } from '../code/schemas.js';

type Operation = PublisherStatus['operations'][number];

const optional = (text: string | null | undefined, scrub: Scrub): string | null => (text == null ? null : scrub(text));

function pendingOf(version: PreviewVersion | null, scrub: Scrub) {
  if (version?.preview_update !== 'migration' || version.code_release === version.live_code_release) return null;
  return {
    codeRelease: version.code_release,
    sourceRevision: optional(version.source_revision, scrub),
    previewRelease: version.site_release,
    preparedAt: version.committed_at,
    liveCodeRelease: version.live_code_release,
  };
}

function newest(rows: readonly Operation[]): Operation | null {
  return rows.reduce<Operation | null>((best, row) => (best === null || row.created_at >= best.created_at ? row : best), null);
}

function attemptOf(row: Operation | null, scrub: Scrub, safeCode: (code: string | null) => string | null) {
  if (row === null) return null;
  return {
    operationId: row.operation_id,
    state: row.state,
    message: optional(row.message, messageScrub(scrub)),
    codeRelease: safeCode(row.code_release),
    sourceRevision: optional(row.source_revision, scrub),
    at: row.created_at,
  };
}

const ROLLBACKS: ReadonlySet<string> = new Set(['rollback_full', 'rollback_code']);

// The last deploy as stored (written by core, its texts already safe), scrubbed again on the way out.
function deployOf(record: CodeDeploy | null, scrub: Scrub) {
  if (record === null) return null;
  const { result, mode, revision, codeRelease, previewRelease, siteRelease, code, reason, gates, at } = record;
  const scrubMessage = messageScrub(scrub);
  const releases = { codeRelease, previewRelease, siteRelease };
  const shownGates = gates.map((g) => ({ ...g, detail: scrubMessage(g.detail) }));
  return { result, mode, revision, ...releases, code, reason: optional(reason, scrubMessage), gates: shownGates, at };
}

export function codeRolloutOf(status: PublisherStatus, version: PreviewVersion | null, scrub: Scrub, safeCode: (code: string | null) => string | null, deploy: { mode: 'auto' | 'manual'; lastDeploy: CodeDeploy | null } = { mode: 'auto', lastDeploy: null }) {
  const liveIsRollback = status.live !== null && ROLLBACKS.has(status.live.operation_kind);
  return {
    pending: pendingOf(version, scrub),
    lastAttempt: attemptOf(newest(status.operations.filter((row) => row.preview_mode === 'migration')), scrub, safeCode),
    rollbackTo: liveIsRollback ? null : (status.live?.parent ?? null),
    liveIsRollback,
    mode: deploy.mode,
    lastDeploy: deployOf(deploy.lastDeploy, scrub),
  };
}

// How a sync tells that its selection ended (sync-select.ts).
import type { SourceDiagnostic } from './plugin-api.js';
import type { SnapshotId } from './snapshots.js';
import type { Selected } from './sync-select.js';

/** What a sync answers for how its selection ended: status, code, message, and `done` with what the selection told. */
export async function selectionAnswer<Done extends { diagnostics: SourceDiagnostic[] }>(
  { status, code, message, told }: Selected,
  snapshot: SnapshotId,
  done: Done,
  kept: () => Promise<string>,
): Promise<[Selected['status'], string | null, string, Done & { snapshot?: SnapshotId }]> {
  if (status === 'selected' || status === 'unchanged') return [status, null, message, { ...done, snapshot }];
  const refused = `${message}; the new changes were NOT accepted, ${await kept()}`;
  return [status, code, refused, { ...done, ...told }];
}

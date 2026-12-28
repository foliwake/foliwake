// The reasons a publication of a preview would be refused that its own facts prove: the source snapshots it was built
// from, and its code against live's. The admin's release view and `channels.changes` with `detail` both tell them.
// They are advice: a snapshot that differs in its tables alone may still pass (src/publish/expected-version.ts).

export type PreviewBlockCode = 'SNAPSHOT_CHANGED' | 'CODE_CHANGED' | 'PREVIEW_UNVERIFIED';

/** A reason with the evidence the server has. */
export interface PreviewBlock {
  code: PreviewBlockCode;
  message: string;
  /** What resolves it. */
  action: string;
  evidence: Record<string, string | null>;
}

/** The snapshot of each source. */
type Snapshots = Readonly<Record<string, { snapshot: string }>>;

export interface PreviewFacts {
  preview: { release: string; code: string | null };
  live: { code: string | null } | null;
  /** The snapshots the preview was built from (null: not recorded here). */
  inputs: Snapshots | null;
  /** The snapshots selected now. */
  selections: Snapshots;
  codeCurrent: boolean;
  pendingCode: string | null;
}

const AGAIN = 'Update the preview and review it again.';

function snapshotReasons(inputs: Snapshots, selections: Snapshots): PreviewBlock[] {
  const ids = [...new Set([...Object.keys(inputs), ...Object.keys(selections)])].sort();
  return ids
    .filter((id) => inputs[id]?.snapshot !== selections[id]?.snapshot)
    .map((id) => ({
      code: 'SNAPSHOT_CHANGED' as const,
      message: `A newer version of "${id}" was fetched after this preview was prepared.`,
      action: AGAIN,
      evidence: { source: id, preview: inputs[id]?.snapshot ?? null, selected: selections[id]?.snapshot ?? null },
    }));
}

export function previewBlocks(input: PreviewFacts): PreviewBlock[] {
  const { preview, live, inputs, selections } = input;
  const reasons: PreviewBlock[] = [];
  if (inputs === null && Object.keys(selections).length > 0) {
    const message = 'The versions of the sources this preview was prepared from are not recorded here.';
    reasons.push({ code: 'PREVIEW_UNVERIFIED', message, action: AGAIN, evidence: { preview: preview.release } });
  }
  if (inputs !== null) reasons.push(...snapshotReasons(inputs, selections));
  if (live && !input.codeCurrent && !input.pendingCode) {
    const message = 'The site code changed after this preview was prepared.';
    reasons.push({
      code: 'CODE_CHANGED',
      message,
      action: AGAIN,
      evidence: { preview: preview.code, live: live.code },
    });
  }
  return reasons;
}

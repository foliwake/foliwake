// Durable evidence of which attempt selected a snapshot, written under the
// state lease before selected.json is replaced (spec: "Снимок выбран, итог не
// записан"). selected.json alone is not enough: a newer selection replaces it,
// and a crash between the selection and the attempt's outcome leaves the
// attempt `running`, later `interrupted`.
//
// Each selection writes its own row `selecting` first, and marks the selection
// it replaces `selected`: that one was selected.json when it was replaced. So
// after a crash, an attempt was selected when its row says `selected`, or when
// selected.json still names its sequence. A row left `selecting` under a newer
// selection was never selected: the newer one would have confirmed it.
import type { DatabaseSync } from 'node:sqlite';

import { type Digest } from '../shared/canonical.js';
import { type SelectOutcome, type SnapshotId, type SourceSite, readSelection, selectSnapshot } from './snapshots.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS source_selections (
  site TEXT NOT NULL,
  source TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('selecting', 'selected')),
  at TEXT NOT NULL,
  PRIMARY KEY (site, source, sequence)
);
`;

type Request = { snapshot: SnapshotId; configDigest: Digest; sequence: number; currentConfigDigest: Digest | null; readsRecorded?: boolean; now?: () => Date };

/** selectSnapshot() with its evidence; `db` is the connection of the caller's state lease. */
export async function selectWithEvidence(db: DatabaseSync, site: Pick<SourceSite, 'id' | 'stateDir'>, sourceId: string, request: Request): Promise<SelectOutcome> {
  const at = (request.now ?? (() => new Date()))().toISOString();
  db.exec(SCHEMA);
  const replaced = await readSelection(site, sourceId);
  if (replaced) db.prepare("INSERT INTO source_selections (site, source, sequence, snapshot, state, at) VALUES (?, ?, ?, ?, 'selected', ?) ON CONFLICT (site, source, sequence) DO UPDATE SET state = 'selected'").run(site.id, sourceId, replaced.sequence, replaced.snapshot, at);
  db.prepare("INSERT INTO source_selections (site, source, sequence, snapshot, state, at) VALUES (?, ?, ?, ?, 'selecting', ?) ON CONFLICT (site, source, sequence) DO NOTHING").run(site.id, sourceId, request.sequence, request.snapshot, at);
  // Nothing is written after the selection: selected.json naming this sequence is the evidence until a
  // newer selection replaces it and confirms this row above. A failure after the selection cannot hide it.
  return selectSnapshot(site, sourceId, request);
}

/** Whether this attempt selected its snapshot, by the evidence and the current selection. */
export async function attemptSelected(db: DatabaseSync, site: Pick<SourceSite, 'id' | 'stateDir'>, sourceId: string, sequence: number): Promise<boolean> {
  const current = await readSelection(site, sourceId);
  if (current?.sequence === sequence) return true;
  db.exec(SCHEMA);
  return db.prepare("SELECT 1 FROM source_selections WHERE site = ? AND source = ? AND sequence = ? AND state = 'selected'").get(site.id, sourceId, sequence) !== undefined;
}

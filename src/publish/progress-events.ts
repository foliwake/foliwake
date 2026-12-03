// The publisher's progress events (PublisherOptions.onProgress): which stage an operation is in, for the
// CLI, the admin's jobs and core operations; the pages built so far while a rebuild runs.
import type { OperationKind } from './db.js';
import type { OperationId } from './records.js';

export type ProgressStage = 'validating' | 'capturing' | 'uploading' | 'preparing-images' | 'building' | 'committing' | 'committed' | 'purging' | 'done';

/** One event of an operation's progress. */
export interface PublishProgress {
  operationId: OperationId;
  kind: OperationKind;
  stage: ProgressStage;
  pages: string[];
  /**
   * Stage 'committed' only (W3): the publisher's own commit time and the time its final cache refresh is due
   * (epoch ms; the same values it stores with the queued invalidations), so a listener never derives them from
   * when it happened to receive the event.
   */
  committedAt?: number;
  finalDueAt?: number;
  /** Stage 'building' only: pages built so far of the pages this operation builds (one event per page). */
  built?: { done: number; total: number };
}

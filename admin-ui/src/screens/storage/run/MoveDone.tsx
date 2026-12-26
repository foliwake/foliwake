// A finished move on the summary: one result line at the top (where to, when, how many files were copied and
// checked, that publishing is open again when it was paused, and any warning such as a cache that was not
// refreshed), and at the bottom that the old copy is kept. Moving back and removing the old copy come with
// the next update; nothing here pretends to offer them.
import { CircleCheck } from 'lucide-react';

import type { MoveView } from '../../../api/storage-move-types';
import type { StorageSummary } from '../../../api/storage-types';
import { fileCount } from '../summary-texts';
import { doneWhen, placeName } from './run-texts';

import { Note } from '@/components/note';

/** Whether the summary says the old copy of a finished move is still kept. */
export function keepsOldCopy(summary: StorageSummary): boolean {
  return summary.moveUnavailable?.code === 'STORAGE_PREVIOUS_KEPT';
}

export function MoveDoneLine({ move }: { move: MoveView }) {
  const to = placeName(move, 'to');
  const files = fileCount(move.objects.total ?? move.objects.copied);
  return (
    <div className="grid gap-3">
      <div
        className="bg-info-surface flex items-start gap-2.5 rounded-md px-3.5 py-3 text-sm"
        role="status"
        data-testid="move-done"
        data-paused-publishing={move.pausePublishing ? 'true' : 'false'}
      >
        <CircleCheck className="text-success mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <p>
          <strong>
            Moved to {to} {doneWhen(move.finishedAt ?? move.updatedAt)}.
          </strong>{' '}
          {files} copied and checked. Live and preview now come from {to}.
          {move.pausePublishing ? ' Publishing is open again.' : null}
        </p>
      </div>
      {(move.warnings ?? []).map((warning) => (
        <Note key={warning.code} title="One thing to check." warning>
          {warning.message}
        </Note>
      ))}
    </div>
  );
}

export function OldCopyKept({ move }: { move: MoveView }) {
  const from = placeName(move, 'from');
  return (
    <div className="grid gap-1 border-t pt-4 text-sm" data-testid="move-old-copy">
      <h3 className="text-sm font-semibold">The old copy is kept</h3>
      <p className="text-muted-foreground">
        The copy on {from} stays as it was {doneWhen(move.switchedAt ?? move.updatedAt)}; nothing was deleted from it.
        Moving back to it and removing it come in the next update. A site with a media catalog cannot move back: it
        moves to a new, empty bucket.
      </p>
    </div>
  );
}

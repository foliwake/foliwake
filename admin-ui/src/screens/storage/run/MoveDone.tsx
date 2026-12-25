// A finished move on the summary: one result line at the top (where to, when, how many files were copied and
// checked, that publishing is open again when it was paused, and any warning such as a cache that was not
// refreshed). The old copy it kept is the summary's own (`previous`, OldCopy.tsx).
import { CircleCheck } from 'lucide-react';

import type { MoveView } from '../../../api/storage-move-types';
import { fileCount } from '../summary-texts';
import { doneWhen, placeName } from './run-texts';

import { Note } from '@/components/note';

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

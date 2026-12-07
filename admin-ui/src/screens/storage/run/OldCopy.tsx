// The old copy a move kept, at the bottom of the summary (`storageSummary.previous`): where it is and since
// when, and for the owner Move back… (a move onto it: the drawer opens at Confirm) and Remove old copy… (its
// own typed confirmation, RemoveOldCopy.tsx). While it is removed the panel follows the removal; a removal
// that stopped says core's text and is asked for again. Once it is gone, what was deleted is said once.
import { Undo2 } from 'lucide-react';

import type { PreviousCopy } from '../../../api/storage-types';
import { moveBackLabel, oldCopyKeysMissing, oldCopyLine, removedLine } from './old-copy-texts';
import { RemoveOldCopy } from './RemoveOldCopy';
import type { OldCopyRemoval, RemoveOperation } from './use-old-copy';
import { isRunning } from './use-operation';

import { ICON } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const WAY_BACK =
  'Moving back also copies anything published since. Remove the old copy when you no longer need a way back.';

interface OldCopyProps {
  previous: PreviousCopy | null;
  owner: boolean;
  removal: OldCopyRemoval;
  /** The storage the site uses now, in running text. */
  current: string;
  onMoveBack: () => void;
}

function Actions({
  previous,
  removal,
  onMoveBack,
}: Pick<OldCopyProps, 'removal' | 'onMoveBack'> & { previous: PreviousCopy }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 max-sm:grid max-sm:w-full">
      <button
        type="button"
        className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11 max-sm:w-full')}
        onClick={onMoveBack}
        data-testid="old-copy-move-back"
      >
        <Undo2 aria-hidden="true" />
        {moveBackLabel(previous)}
      </button>
      <button
        type="button"
        className={cn(textButtonClass, 'text-sm max-sm:min-h-11')}
        onClick={removal.show}
        data-testid="old-copy-remove"
      >
        Remove old copy…
      </button>
    </div>
  );
}

/** The removal stopped: its operation ended without success while the copy is still `removing`. */
function stoppedRemoval(operation: RemoveOperation | null): RemoveOperation | null {
  return operation && !isRunning(operation) && operation.state !== 'succeeded' ? operation : null;
}

function Removing({ owner, removal }: Pick<OldCopyProps, 'owner' | 'removal'>) {
  const stopped = stoppedRemoval(removal.operation);
  if (!stopped) {
    return (
      <p className="text-muted-foreground flex items-center gap-2" role="status" data-testid="old-copy-removing">
        <Spinner className="size-4" />
        Its files are being deleted. You can leave this page.
      </p>
    );
  }
  return (
    <div className="grid justify-items-start gap-2" role="alert" data-testid="old-copy-remove-stopped">
      <p className="text-destructive flex items-start gap-2">
        <ICON.danger className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>
          <strong>The removal stopped.</strong> {stopped.error?.message ?? 'Its operation did not end.'}
        </span>
      </p>
      {owner ? (
        <button type="button" className={cn(textButtonClass, 'text-sm max-sm:min-h-11')} onClick={removal.show}>
          Remove again…
        </button>
      ) : null}
    </div>
  );
}

function Kept({ previous, owner, removal, onMoveBack }: Omit<OldCopyProps, 'current'> & { previous: PreviousCopy }) {
  const removing = previous.state === 'removing';
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3 border-t pt-4 text-sm"
      data-testid="move-old-copy"
      data-state={previous.state}
    >
      <div className="grid min-w-0 flex-[1_1_18rem] gap-0.5">
        <h3 className="text-sm font-semibold">{removing ? 'The old copy is being removed' : 'The old copy is kept'}</h3>
        <p className="text-muted-foreground wrap-anywhere">
          {oldCopyLine(previous)}
          {removing ? null : <> {WAY_BACK}</>}
        </p>
        {oldCopyKeysMissing(previous) ? (
          <p className="text-warning" data-testid="old-copy-keys-missing">
            A key variable of the old copy is not set on this server; moving back and removing it need both.
          </p>
        ) : null}
        {removing ? <Removing owner={owner} removal={removal} /> : null}
      </div>
      {owner && !removing ? <Actions previous={previous} removal={removal} onMoveBack={onMoveBack} /> : null}
    </div>
  );
}

/** What the removal deleted, once the old copy is gone (said by the page that saw it end). */
function Removed({ operation }: { operation: RemoveOperation | null }) {
  if (operation?.state !== 'succeeded' || !operation.result) return null;
  return (
    <p className="text-muted-foreground border-t pt-4 text-sm" role="status" data-testid="old-copy-removed">
      {removedLine(operation.result)}
    </p>
  );
}

export function OldCopy({ previous, current, ...props }: OldCopyProps) {
  const dialog = props.removal.dialog.open ? (
    <RemoveOldCopy dialog={props.removal.dialog} current={current} onRemove={props.removal.remove} />
  ) : null;
  return (
    <>
      {previous ? <Kept previous={previous} {...props} /> : <Removed operation={props.removal.operation} />}
      {dialog}
    </>
  );
}

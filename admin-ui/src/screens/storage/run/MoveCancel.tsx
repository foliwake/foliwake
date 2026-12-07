// Cancelling a stopped or failed move, before its switch: the owner confirms that the partial copy on the new
// storage is deleted (the storage the site uses is not touched), then the cancel runs on the Storage tab in
// the summary's place, and once it ended its result stands above the summary: what was deleted, and refs of
// the old copy that someone else changed and the cancel left alone. A cancel that stopped says core's fixed
// text and is asked for again (it goes on where it was).
import { CircleX } from 'lucide-react';

import type { MoveView } from '../../../api/storage-move-types';
import type { CancelStorageMoveResult, OperationWith } from '../../../api/storage-old-copy-types';
import { fileCount } from '../summary-texts';
import { cancelledHeadline, cancelledLine, refsLeftLine, refsRestoredLine } from './old-copy-texts';
import { placeName } from './run-texts';
import { ActionProblem, OwnerOnly, RunSheet } from './RunSheet';
import type { MoveAction } from './use-storage-move';
import { isRunning } from './use-operation';

import { ICON } from '@/components/icons';
import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export type CancelOperation = OperationWith<CancelStorageMoveResult>;

interface CancelConfirmProps {
  site: string;
  move: MoveView;
  onKeep: () => void;
  onCancel: () => void;
}

/** "Cancel the move?": what is deleted and what is not, before anything is. */
export function CancelConfirm({ site, move, onKeep, onCancel }: CancelConfirmProps) {
  const to = placeName(move, 'to');
  const footer = (
    <>
      <button type="button" className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')} onClick={onKeep}>
        Keep the move
      </button>
      <button
        type="button"
        className={cn(buttonVariants({ variant: 'destructive' }), 'max-sm:h-11')}
        onClick={onCancel}
        data-testid="move-cancel-confirm"
      >
        Delete the partial copy
      </button>
    </>
  );
  return (
    <Modal title="Cancel the move?" onClose={onKeep} footer={footer} testId="move-cancel-dialog">
      <Note title={`The partial copy on ${to} is deleted.`} warning>
        Every file this move added there is deleted ({fileCount(move.objects.copied)} copied so far). Files that were
        there before stay.
      </Note>
      <p>
        {site} keeps using {placeName(move, 'from')}; nothing there is touched. Visitors are not affected. To move
        later, start a new move.
      </p>
    </Modal>
  );
}

/** The cancel's own operation stopped (it failed, or recovery settled it): core's text. */
function cancelStopped(operation: CancelOperation | null): boolean {
  return operation !== null && !isRunning(operation) && operation.state !== 'succeeded';
}

function CancelFoot({ action, onCancel }: { action: MoveAction; onCancel: () => void }) {
  const busy = action.state === 'busy' && action.what === 'cancel';
  return (
    <>
      <button
        type="button"
        className={cn(buttonVariants(), 'max-sm:h-11')}
        disabled={busy}
        aria-describedby="move-cancel-hint"
        onClick={onCancel}
        data-testid="move-cancel-again"
      >
        {busy ? <Spinner className="size-4" /> : null}
        {busy ? 'Cancelling…' : 'Cancel again'}
      </button>
      <p className="text-muted-foreground min-w-0 flex-1 basis-60 text-sm" id="move-cancel-hint">
        It goes on where it stopped; files already deleted stay deleted.
      </p>
      <ActionProblem action={action} />
    </>
  );
}

interface CancelRunProps {
  site: string;
  move: MoveView;
  operation: CancelOperation | null;
  action: MoveAction;
  owner: boolean;
  onCancel: () => void;
}

/** A cancel that runs, or stopped: in the summary's place until it ends. */
export function CancelRun({ site, move, operation, action, owner, onCancel }: CancelRunProps) {
  const stopped = cancelStopped(operation);
  const quiet = <p className="text-muted-foreground text-sm">You can leave this page.</p>;
  const again = owner ? <CancelFoot action={action} onCancel={onCancel} /> : <OwnerOnly what="cancel the move" />;
  return (
    <RunSheet move={move} foot={stopped ? again : quiet}>
      <p className="flex items-center gap-2 text-base leading-snug" data-testid="move-cancelling">
        {stopped ? null : <Spinner className="size-4" />}
        <strong>
          {stopped ? 'The move to ' : 'Cancelling the move to '}
          {placeName(move, 'to')}
          {stopped ? ' is not cancelled yet.' : '.'}
        </strong>
      </p>
      <p className="text-sm">
        {stopped ? 'Some files' : 'The files'} this move added to {placeName(move, 'to')}{' '}
        {stopped ? 'may still be there' : 'are being deleted'}. {site} still uses {placeName(move, 'from')}; visitors
        are not affected.
      </p>
      {stopped ? (
        <div
          className="bg-danger-surface flex items-start gap-2.5 rounded-md px-3.5 py-3 text-sm"
          role="alert"
          data-testid="move-cancel-error"
          data-code={operation?.error?.code ?? 'UNKNOWN'}
        >
          <ICON.danger className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p>
            <strong>The cancel stopped.</strong> {operation?.error?.message ?? 'Its operation did not end.'}
          </p>
        </div>
      ) : null}
    </RunSheet>
  );
}

/** A cancelled move above the summary: when, what was deleted, refs put back or left alone. */
export function CancelledLine({
  site,
  move,
  operation,
}: {
  site: string;
  move: MoveView;
  operation: CancelOperation | null;
}) {
  const result = operation?.result ?? null;
  const left = refsLeftLine(result);
  const restored = refsRestoredLine(result);
  return (
    <div className="grid gap-3">
      <div
        className="bg-muted flex items-start gap-2.5 rounded-md px-3.5 py-3 text-sm"
        role="status"
        data-testid="move-cancelled"
      >
        <CircleX className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <p>
          <strong>{cancelledHeadline(move)}</strong> {cancelledLine(site, move, result)}
          {restored ? ` ${restored}` : null}
        </p>
      </div>
      {left ? (
        <div data-testid="move-cancel-refs-left">
          <Note title="One thing to check." warning>
            {left}
          </Note>
        </div>
      ) : null}
    </div>
  );
}

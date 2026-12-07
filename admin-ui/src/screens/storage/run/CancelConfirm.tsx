// "Cancel the move…" on a stopped or failed move and its confirmation: what is deleted (every file this move
// added to the new storage) and what is not (the storage the site uses), then the site ID typed again. The
// dialog belongs to the move it was opened for: when the tab reads another move meanwhile (another client
// cancelled this one and started a new one), the dialog closes, and a confirmation only ever sends the id of
// the move it was opened for.
import { useEffect, useState } from 'react';

import type { MoveView } from '../../../api/storage-move-types';
import { typedMatches } from '../move/plan-texts';
import { fileCount } from '../summary-texts';
import { TypedSiteId } from '../TypedSiteId';
import type { CancelMove } from './MoveCancel';
import { placeName } from './run-texts';
import type { MoveAction } from './use-storage-move';

import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const TYPED_ID = 'move-cancel-typed';

interface CancelConfirmProps {
  site: string;
  move: MoveView;
  typed: string;
  onTyped: (typed: string) => void;
  onKeep: () => void;
  onConfirm: () => void;
}

function Footer({ ok, onKeep, onConfirm }: { ok: boolean; onKeep: () => void; onConfirm: () => void }) {
  return (
    <>
      {ok ? null : (
        <p className="text-muted-foreground self-center text-sm" id="move-cancel-why" data-testid="move-cancel-why">
          Type the site ID first.
        </p>
      )}
      <button type="button" className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')} onClick={onKeep}>
        Keep the move
      </button>
      <button
        type="button"
        className={cn(buttonVariants({ variant: 'destructive' }), 'max-sm:h-11', !ok && 'opacity-50')}
        aria-disabled={ok ? undefined : true}
        aria-describedby={ok ? undefined : 'move-cancel-why'}
        onClick={onConfirm}
        data-testid="move-cancel-confirm"
      >
        Delete the partial copy
      </button>
    </>
  );
}

/** "Cancel the move?": what is deleted and what is not, and the site ID typed again. */
export function CancelConfirm({ site, move, typed, onTyped, onKeep, onConfirm }: CancelConfirmProps) {
  const to = placeName(move, 'to');
  const footer = <Footer ok={typedMatches(typed, site)} onKeep={onKeep} onConfirm={onConfirm} />;
  return (
    <Modal
      title="Cancel the move?"
      onClose={onKeep}
      footer={footer}
      testId="move-cancel-dialog"
      initialFocus={`#${TYPED_ID}`}
    >
      <Note title={`The partial copy on ${to} is deleted.`} warning>
        Every file this move added there is deleted ({fileCount(move.objects.copied)} copied so far). Files that were
        there before stay.
      </Note>
      <p>
        {site} keeps using {placeName(move, 'from')}; nothing there is touched. Visitors are not affected. To move
        later, start a new move.
      </p>
      <TypedSiteId id={TYPED_ID} site={site} typed={typed} onTyped={onTyped} />
    </Modal>
  );
}

/** The move the dialog is open for (null: closed) and the ID typed in it; another move read closes it. */
function useConfirmFor(move: MoveView) {
  const [asking, setAsking] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  useEffect(() => {
    if (asking === null || asking === move.id) return;
    setAsking(null);
    setTyped('');
  }, [asking, move.id]);
  const open = () => {
    setTyped('');
    setAsking(move.id);
  };
  const close = () => setAsking(null);
  return { asking: asking === move.id ? asking : null, typed, setTyped, open, close };
}

interface CancelButtonProps {
  site: string;
  move: MoveView;
  action: MoveAction;
  onCancel: CancelMove;
}

export function CancelButton({ site, move, action, onCancel }: CancelButtonProps) {
  const dialog = useConfirmFor(move);
  const busy = action.state === 'busy' && action.what === 'cancel';
  const confirm = () => {
    // Checked again here: the button is focusable while closed, so that its reason is read.
    if (dialog.asking === null || !typedMatches(dialog.typed, site)) return;
    const confirmed = dialog.asking;
    dialog.close();
    onCancel(confirmed);
  };
  return (
    <>
      <button
        type="button"
        className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')}
        disabled={action.state === 'busy'}
        aria-describedby="move-resume-hint"
        onClick={dialog.open}
        data-testid="move-cancel"
      >
        {busy ? <Spinner className="size-4" /> : null}
        {busy ? 'Cancelling…' : 'Cancel the move…'}
      </button>
      {dialog.asking ? (
        <CancelConfirm
          site={site}
          move={move}
          typed={dialog.typed}
          onTyped={dialog.setTyped}
          onKeep={dialog.close}
          onConfirm={confirm}
        />
      ) : null}
    </>
  );
}

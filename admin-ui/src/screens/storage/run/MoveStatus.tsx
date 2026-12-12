// What the Storage tab shows of the site's move: while it runs or is cancelled, the progress takes the
// summary's place; when it waits for the owner, the stopped or failed state does. A finished, cancelled or
// absent move leaves the summary in place (a finished or cancelled one adds its result line to it, see
// MoveDone.tsx and MoveCancel.tsx).
import { useEffect } from 'react';

import type { MoveView } from '../../../api/storage-move-types';
import { CancelRun, type CancelMove, type CancelOperation } from './MoveCancel';
import { MovePaused } from './MovePaused';
import { MoveRun } from './MoveRun';
import { isActive, isPaused, type CopySample } from './run-texts';
import type { MoveAction } from './use-storage-move';

/** Whether the move takes the summary's place. */
export function showsMove(move: MoveView): boolean {
  return isPaused(move) || isActive(move);
}

interface MoveStatusProps {
  site: string;
  move: MoveView;
  samples: readonly CopySample[];
  action: MoveAction;
  owner: boolean;
  /** The cancel's operation while the move is cancelled (null until read). */
  cancel: CancelOperation | null;
  /** Move focus to the steps once shown (right after the owner started the move). */
  focus: boolean;
  onStop: () => void;
  onResume: () => void;
  onCancel: CancelMove;
}

export function MoveStatus({ focus, cancel, ...props }: MoveStatusProps) {
  useEffect(() => {
    if (focus) document.getElementById('move-run-status')?.focus();
  }, [focus]);
  if (props.move.state === 'cancelling') return <CancelRun {...props} operation={cancel} />;
  if (isPaused(props.move)) return <MovePaused {...props} />;
  return <MoveRun {...props} />;
}

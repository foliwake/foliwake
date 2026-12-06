// What the Storage tab shows of the site's move: while it runs, the progress takes the summary's place;
// when it waits for the owner, the stopped or failed state does. A finished, cancelled or absent move leaves
// the summary in place (a finished one adds its lines to it, see MoveDone.tsx).
import { useEffect } from 'react';

import type { MoveView } from '../../../api/storage-move-types';
import { MovePaused } from './MovePaused';
import { MoveRun } from './MoveRun';
import { isActive, isPaused, type CopySample } from './run-texts';
import type { MoveAction } from './use-storage-move';

import { Note } from '@/components/note';

/** Whether the move takes the summary's place. */
export function showsMove(move: MoveView): boolean {
  return isPaused(move) || (isActive(move) && move.state !== 'cancelling');
}

/** A cancel that runs (it comes with the next update of the dashboard; the engine may already run one). */
export function CancellingNote({ move }: { move: MoveView | null }) {
  if (move?.state !== 'cancelling') return null;
  return <Note title="The move is being cancelled.">The partial copy on the new storage is being deleted.</Note>;
}

interface MoveStatusProps {
  site: string;
  move: MoveView;
  samples: readonly CopySample[];
  action: MoveAction;
  owner: boolean;
  /** Move focus to the steps once shown (right after the owner started the move). */
  focus: boolean;
  onStop: () => void;
  onResume: () => void;
}

export function MoveStatus({ focus, ...props }: MoveStatusProps) {
  useEffect(() => {
    if (focus) document.getElementById('move-run-status')?.focus();
  }, [focus]);
  if (isPaused(props.move)) return <MovePaused {...props} />;
  return <MoveRun {...props} />;
}

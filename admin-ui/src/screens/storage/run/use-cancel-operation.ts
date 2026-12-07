// The cancel of the site's move, while it runs and once it ended: while a move is cancelled or was, its
// view names the cancel's operation (`operation`), whose result says what was deleted and left alone.
import type { CoreClient } from '../../../api/core';
import type { MoveView } from '../../../api/storage-move-types';
import type { CancelStorageMoveResult } from '../../../api/storage-old-copy-types';
import { useOperation } from './use-operation';

/** The cancel's operation of a cancelling or cancelled move; null for any other move, or until read. */
export function useCancelOperation(core: CoreClient, siteId: string, move: MoveView | null) {
  const cancelled = move?.state === 'cancelling' || move?.state === 'cancelled';
  return useOperation<CancelStorageMoveResult>(core, siteId, cancelled ? move.operation : null);
}

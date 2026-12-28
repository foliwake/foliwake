// The life of what one file is looked at with: closed, on its way, shown, or not shown for a reason. The file is asked
// for when it is opened, and everything is given back when it is closed, replaced or taken off the page.
import { useCallback, useEffect, useRef, useState } from 'react';

import { failureOf } from '../../use-answer';
import { NotShown } from './problem';

export type LookState<What> =
  | { is: 'closed' }
  | { is: 'loading' }
  | { is: 'shown'; what: What }
  | { is: 'failed'; reason: string; isFinal: boolean };

const CLOSED = { is: 'closed' } as const;
const LOADING = { is: 'loading' } as const;

/** Closes the heavy one that is open: the browser holds one of them at a time. */
let closeHeavy: (() => void) | null = null;

export interface Looking<What> {
  /** Fetches and checks what is shown; another function is another file, so it is memoized by what it reads. */
  load: (signal: AbortSignal) => Promise<What>;
  /** Opened by itself, with the details. */
  isAtOnce: boolean;
  /** So large in the browser that opening one closes the one before. */
  isHeavy: boolean;
}

type Opening<What> = Pick<Looking<What>, 'load' | 'isHeavy'>;

/** Opens a file; the answer closes it. `tell` hears what becomes of it, and nothing after it was closed. */
function openFile<What>({ load, isHeavy }: Opening<What>, tell: (state: LookState<What>) => void): () => void {
  const { signal, abort } = abortable();
  const close = () => {
    if (signal.aborted) return;
    abort();
    if (closeHeavy === close) closeHeavy = null;
    tell(CLOSED);
  };
  if (isHeavy) {
    closeHeavy?.();
    closeHeavy = close;
  }
  tell(LOADING);
  load(signal).then(
    (what) => signal.aborted || tell({ is: 'shown', what }),
    (error: unknown) => {
      if (signal.aborted) return;
      tell({ is: 'failed', reason: failureOf(error).message, isFinal: error instanceof NotShown });
    },
  );
  return close;
}

function abortable() {
  const controller = new AbortController();
  return { signal: controller.signal, abort: () => controller.abort() };
}

export function useLook<What>({ load, isAtOnce, isHeavy }: Looking<What>) {
  const [state, setState] = useState<LookState<What>>(isAtOnce ? LOADING : CLOSED);
  const closing = useRef<(() => void) | null>(null);
  const close = useCallback(() => closing.current?.(), []);
  const open = useCallback(() => {
    close();
    closing.current = openFile({ load, isHeavy }, setState);
  }, [close, load, isHeavy]);
  // Another file is another look, and none is left open by a page that went away.
  useEffect(() => {
    if (isAtOnce) open();
    return close;
  }, [open, close, isAtOnce]);
  return { state, open, close };
}

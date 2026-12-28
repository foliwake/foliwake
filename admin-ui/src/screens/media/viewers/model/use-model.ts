// The life of one model on the page: closed, on its way, looked at, or not shown for a reason. The 3D library and the
// file are fetched when it is opened, and everything is given back when it is closed, replaced or taken off the page.
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';

import { failureOf } from '../../use-answer';
import type { ViewerProps } from '../viewer';
import { MODEL_MAX_BYTES } from './limits';
import { ModelProblem, logProblem } from './problem';
import type { ShownModel } from './show-model';
import type { ModelControls } from './stage';
import { type OpenModel, endTurn, takeTurn } from './turns';

/** The controls of a model that is closed do nothing. */
export type ModelState =
  | { is: 'closed' }
  | { is: 'loading' }
  | { is: 'shown'; contents: string; controls: ModelControls }
  | { is: 'failed'; reason: string };

/**
 * Why a signal is aborted, made once and here: a signal keeps its reason, and an error made where a model breaks keeps
 * what was at work there, which is the model.
 */
const ENDED = new DOMException('The model was closed.', 'AbortError');

const CLOSED: ModelState = { is: 'closed' };

/** The 3D library, which is fetched with the first model that is opened. */
const library = () =>
  import('./show-model').catch((cause: unknown) => {
    throw new ModelProblem('What draws it could not be loaded. Try again, or read the page anew.', { cause });
  });

type Opened = Pick<ViewerProps, 'item' | 'source'>;

/**
 * Opens a model in `host`; the answer closes it. `tell` hears what becomes of it, and nothing after its end.
 *
 * The model itself is in `shown` and nowhere else: React keeps states and refs of the past, and a model that one of
 * them had would stay in memory after it was closed.
 */
function openModel({ item, source }: Opened, host: HTMLElement, tell: (state: ModelState) => void): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let shown: ShownModel | null = null;
  const end = (state: ModelState) => {
    if (signal.aborted) return;
    endTurn(turn);
    controller.abort(ENDED);
    shown?.close();
    shown = null;
    tell(state);
  };
  const turn: OpenModel = { item, view: () => shown?.view() ?? null, close: () => end(CLOSED) };
  const fail = (error: unknown) => {
    if (signal.aborted) return;
    logProblem('A model is not shown.', error);
    end({ is: 'failed', reason: failureOf(error).message });
  };
  const controls: ModelControls = {
    turn: (right, down) => shown?.turn(right, down),
    zoom: (by) => shown?.zoom(by),
    reset: () => shown?.reset(),
  };
  const view = takeTurn(turn);
  const show = async () => {
    const [{ showModel }, file] = await Promise.all([library(), source.read(MODEL_MAX_BYTES, signal)]);
    signal.throwIfAborted();
    const model = await showModel({ host, file, view, signal, onBroken: fail });
    if (signal.aborted) return model.close();
    shown = model;
    tell({ is: 'shown', contents: model.contents, controls });
  };
  tell({ is: 'loading' });
  show().catch(fail);
  return turn.close;
}

export function useModel({ item, source }: Opened, host: RefObject<HTMLElement | null>) {
  const [state, setState] = useState<ModelState>(CLOSED);
  const closing = useRef<(() => void) | null>(null);
  const close = useCallback(() => closing.current?.(), []);
  const open = () => {
    if (host.current !== null) closing.current = openModel({ item, source }, host.current, setState);
  };
  // Another file is another model, and none is left open by a page that went away.
  useEffect(() => close, [source, close]);
  return { state, open, close };
}

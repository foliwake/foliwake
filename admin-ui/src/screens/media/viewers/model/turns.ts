// One model is open at a time: a browser gives a page few contexts of the graphics card, and takes the oldest away when
// there are too many. The one that is opened closes the one before, and starts from where that one was looked at when
// both are versions of one item.
import type { ModelView } from './view';

export interface OpenModel {
  item: string;
  /** Null while it is not drawn yet. */
  view: () => ModelView | null;
  close: () => void;
}

let open: OpenModel | null = null;
let last: { item: string; view: ModelView } | null = null;

/** Takes the turn of `model` away, if it has it, and keeps where it was looked at from. */
export function endTurn(model: OpenModel): void {
  if (open !== model) return;
  const view = model.view();
  if (view !== null) last = { item: model.item, view };
  open = null;
}

/** Closes the model that is open, and answers from where the last version of the same item was looked at. */
export function takeTurn(model: OpenModel): ModelView | null {
  open?.close();
  open = model;
  return last?.item === model.item ? last.view : null;
}

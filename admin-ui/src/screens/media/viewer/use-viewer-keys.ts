// The keys of the viewer. An arrow alone changes what is shown; with Shift it moves the picture.
import type { KeyboardEvent } from 'react';

import type { Point } from './view-math';

export interface ViewerActions {
  previous: (() => void) | null;
  next: (() => void) | null;
  /** Another version in the same place: 1 is newer, -1 is earlier. */
  version: (by: 1 | -1) => void;
  move: (by: Point) => void;
  zoom: (direction: 1 | -1) => void;
  fit: () => void;
  real: () => void;
}

/** Pixels of one press. */
const MOVE = 80;

const DIRECTIONS: Readonly<Record<string, Point>> = {
  ArrowLeft: { x: MOVE, y: 0 },
  ArrowRight: { x: -MOVE, y: 0 },
  ArrowUp: { x: 0, y: MOVE },
  ArrowDown: { x: 0, y: -MOVE },
};

function actionOf(key: string, actions: ViewerActions): (() => void) | null {
  switch (key) {
    case 'ArrowLeft':
      return () => actions.previous?.();
    case 'ArrowRight':
      return () => actions.next?.();
    case 'ArrowUp':
      return () => actions.version(1);
    case 'ArrowDown':
      return () => actions.version(-1);
    case '+':
    case '=':
      return () => actions.zoom(1);
    case '-':
      return () => actions.zoom(-1);
    case '0':
      return actions.fit;
    case '1':
      return actions.real;
    default:
      return null;
  }
}

/** Runs what a key means; keys with Ctrl, Alt or Cmd are the browser's, and a list of versions has its own arrows. */
export function onViewerKey(event: KeyboardEvent<HTMLElement>, actions: ViewerActions): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target instanceof HTMLSelectElement) return;
  const by = event.shiftKey ? DIRECTIONS[event.key] : undefined;
  const run = by ? () => actions.move(by) : actionOf(event.key, actions);
  if (run === null) return;
  event.preventDefault();
  run();
}

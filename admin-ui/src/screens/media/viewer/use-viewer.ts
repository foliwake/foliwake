// The state of the viewer: which versions are in the window, how they lie there, and what the buttons and keys do.
import { useEffect, useState } from 'react';

import type { CoreClient } from '../../../api/core';
import { DETAIL_SIDE } from '../../../api/media-files';
import type { MediaItem } from '../../../api/media-types';
import { usePhone } from '../../../shell/use-phone';
import { type Copy, useCopies } from './use-copies';
import { type Listing, useShown } from './use-shown';
import type { ViewerActions } from './use-viewer-keys';
import { type Frame, FIT, type Point, type Size, type View, longSide, moved, resized, zoomed } from './view-math';
import { type Pair, pairFor, versionBeside } from './version-pair';
import { originalSize } from './viewer-words';

/** How much one press of a zoom button enlarges. */
const ZOOM_STEP = 1.5;

/** The long side of the largest copy of any version: every version fits the window at the same size. */
function mostOf(item: MediaItem | null, copies: readonly Copy[]): number {
  const known = (item?.versions ?? []).map(originalSize).filter((size) => size !== null);
  const loaded = copies.filter((copy) => copy.kind === 'ready');
  return Math.max(1, ...[...known, ...loaded].map((size) => Math.min(DETAIL_SIDE, longSide(size))));
}

/** The versions beside the shown one, and the two compared: fetched before they are asked for. */
function versionsNear(item: MediaItem | null, n: number, pair: Pair | null): number[] {
  if (item === null) return [];
  const near = [versionBeside(item, n, 1), versionBeside(item, n, -1), pair?.left, pair?.right];
  return near.filter((each) => each !== null && each !== undefined);
}

/** One version in the window. */
export interface Pane {
  n: number;
  copy: Copy;
  /** Null until the picture and the size of the window are known. */
  frame: Frame | null;
}

/** How the versions lie in the window: all of them alike. */
function useView() {
  const [view, setView] = useState<View>(FIT);
  const by = (frame: Frame | null, change: (view: View, frame: Frame) => View) => {
    if (frame) setView((now) => change(now, frame));
  };
  const actionsFor = (frame: Frame | null) => ({
    move: (to: Point) => by(frame, (now, of) => moved(now, of, to)),
    zoom: (direction: 1 | -1) => by(frame, (now, of) => zoomed(now, of, ZOOM_STEP ** direction)),
    fit: () => setView(FIT),
    real: () => by(frame, (now, of) => resized(now, of, longSide(of.picture))),
  });
  return { view, setView, actionsFor };
}

export function useViewer(core: CoreClient, site: string, start: { item: MediaItem; n: number }, listing: Listing) {
  const isNarrow = usePhone();
  const shown = useShown(core, site, start, listing);
  const { id, item, n, pair, setPair, setVersion } = shown;
  const { view, setView, actionsFor } = useView();
  const [stage, setStage] = useState<Size | null>(null);

  // On a phone the two compared versions take turns in one place.
  const versions = pair === null || isNarrow ? [n] : [pair.left, pair.right];
  const wanted = [...versions, ...versionsNear(item, n, pair)];
  const copyOf = useCopies(wanted.map((version) => ({ site, item: id, version })));
  const copies = versions.map((version) => copyOf({ site, item: id, version }));
  const most = mostOf(item, copies);
  const panes = versions.map((version, index): Pane => {
    const copy = copies[index]!;
    const frame = copy.kind === 'ready' && stage ? { picture: copy, stage, most } : null;
    return { n: version, copy, frame };
  });
  const main = panes.at(-1)!;

  const walk = (go: (() => void) | null) => {
    if (go === null) return null;
    return () => {
      setView(FIT);
      go();
    };
  };
  const actions: ViewerActions = {
    ...actionsFor(main.frame),
    previous: walk(shown.previous),
    next: walk(shown.next),
    version(by) {
      if (item === null || (pair !== null && !isNarrow)) return;
      const inPair = pair && (by === 1 ? pair.right : pair.left);
      const to = inPair ?? versionBeside(item, n, by);
      if (to !== null) setVersion(to);
    },
  };
  const compare = () => {
    const made = pair === null && item !== null ? pairFor(item, n) : null;
    setPair(made);
    if (made) setVersion(made.right);
  };
  /** Another version in one of the panes. */
  const pick = (pane: number, to: number) => {
    if (pair !== null) setPair(pane === 0 ? { ...pair, left: to } : { ...pair, right: to });
    if (pair === null || pane === 1) setVersion(to);
  };
  return { ...shown, isNarrow, view, setView, setStage, panes, main, actions, compare, pick };
}

const SETTLED_MS = 400;

/** A text once it stays the same: a pinch changes the zoom many times a second. */
export function useSettled(text: string): string {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(text), SETTLED_MS);
    return () => window.clearTimeout(timer);
  }, [text]);
  return settled;
}

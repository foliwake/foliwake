// How a picture lies in the window of the viewer: how large, and which point of it is in the middle. Two versions are
// looked at with one view: the long side of each is as long on the screen, so the same place is at the same place.

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface View {
  /** The long side on the screen in CSS pixels; null: the whole picture fits the window. */
  side: number | null;
  /** The point of the picture in the middle of the window, 0 to 1. */
  x: number;
  y: number;
}

/** What a view is told from: the picture, the window, and the long side a picture that fits has at most. */
export interface Frame {
  picture: Size;
  stage: Size;
  most: number;
}

export const FIT: View = { side: null, x: 0.5, y: 0.5 };

/** A pixel of the picture is at most this many on the screen. */
const CLOSEST = 8;

export const longSide = ({ width, height }: Size): number => Math.max(width, height);

const shownAs = (picture: Size, side: number): Size => {
  const scale = side / longSide(picture);
  return { width: picture.width * scale, height: picture.height * scale };
};

/** The long side of a picture that just fits; never longer than `most`. */
export function fitSide({ picture, stage, most }: Frame): number {
  const scale = Math.min(stage.width / picture.width, stage.height / picture.height);
  return Math.min(most, Math.max(1, scale * longSide(picture)));
}

export const sideOf = (view: View, frame: Frame): number => view.side ?? fitSide(frame);

/** Keeps the window filled: a side that is shorter than the window stays in its middle. */
function kept(at: number, shown: number, stage: number): number {
  if (shown <= stage) return 0.5;
  const edge = stage / 2 / shown;
  return Math.min(1 - edge, Math.max(edge, at));
}

function placed(side: number, { x, y }: Point, { picture, stage }: Frame): View {
  const shown = shownAs(picture, side);
  return { side, x: kept(x, shown.width, stage.width), y: kept(y, shown.height, stage.height) };
}

/** Makes the picture `factor` times as large; `at`, counted from the middle of the window, stays where it is. */
export function zoomed(view: View, frame: Frame, factor: number, at: Point = { x: 0, y: 0 }): View {
  return resized(view, frame, sideOf(view, frame) * factor, at);
}

/** Gives the picture this long side, from its real size, or the size that fits when that is smaller, up to the closest. */
export function resized(view: View, frame: Frame, wanted: number, at: Point = { x: 0, y: 0 }): View {
  const fits = fitSide(frame);
  const real = longSide(frame.picture);
  const side = Math.min(Math.max(wanted, Math.min(fits, real)), Math.max(fits, real * CLOSEST));
  if (Math.abs(side - fits) < 0.5) return FIT;
  const before = shownAs(frame.picture, sideOf(view, frame));
  const after = shownAs(frame.picture, side);
  const point = { x: view.x + at.x / before.width, y: view.y + at.y / before.height };
  return placed(side, { x: point.x - at.x / after.width, y: point.y - at.y / after.height }, frame);
}

/** Moves the picture with the hand, by pixels of the screen. */
export function moved(view: View, frame: Frame, by: Point): View {
  if (view.side === null) return view;
  const shown = shownAs(frame.picture, view.side);
  return placed(view.side, { x: view.x - by.x / shown.width, y: view.y - by.y / shown.height }, frame);
}

/** Where the picture is drawn in the window. */
export function boxOf(view: View, frame: Frame): Size & { left: number; top: number } {
  const side = sideOf(view, frame);
  const { x, y } = placed(side, view, frame);
  const { width, height } = shownAs(frame.picture, side);
  return { width, height, left: frame.stage.width / 2 - x * width, top: frame.stage.height / 2 - y * height };
}

/** Whether the picture is larger than the window, so that it can be moved. */
export function canMove(view: View, frame: Frame): boolean {
  const { width, height } = boxOf(view, frame);
  return width > frame.stage.width + 0.5 || height > frame.stage.height + 0.5;
}

/** The size on the screen against the pixels of the picture: 100 is one for one. */
export const percentOf = (view: View, frame: Frame): number =>
  Math.round((100 * sideOf(view, frame)) / longSide(frame.picture));

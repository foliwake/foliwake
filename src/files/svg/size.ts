// The width and height of an SVG in whole pixels, for the room a page keeps for it before it is there: what its `svg`
// element says, or the shape of its `viewBox`.

export interface SvgSize {
  width: number;
  height: number;
}

/** CSS pixels in each absolute unit. */
const UNITS: Readonly<Record<string, number>> = {
  '': 1,
  px: 1,
  pt: 96 / 72,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 9.6 / 2.54,
  q: 2.4 / 2.54,
};

const NUMBER = '[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?';
const SPACE = '[ \\t\\r\\n\\f]';
const BETWEEN = `(?:,${SPACE}*|${SPACE}+(?:,${SPACE}*)?)`;

const LENGTH = new RegExp(`^(${NUMBER})(px|pt|pc|in|cm|mm|q)?$`, 'i');
const VIEW_BOX = new RegExp(`^${Array(4).fill(`(${NUMBER})`).join(BETWEEN)}$`, 'i');

/** A browser's layout has no use for more. */
const SIDE_MAX = 100_000;

/** A length in pixels; null for none, and for one that depends on where the picture stands (`100%`, `2em`). */
function pixelsOf(length: string | undefined): number | null {
  const match = LENGTH.exec(length?.trim() ?? '');
  if (match === null) return null;
  const [, number, unit = ''] = match;
  const pixels = Number(number) * UNITS[unit.toLowerCase()]!;
  return pixels > 0 ? pixels : null;
}

function viewBoxOf(text: string | undefined): SvgSize | null {
  const numbers =
    VIEW_BOX.exec(text?.trim() ?? '')
      ?.slice(1)
      .map(Number) ?? [];
  const [, , width = 0, height = 0] = numbers;
  return numbers.every(Number.isFinite) && width > 0 && height > 0 ? { width, height } : null;
}

const SHAPE_KEPT_FROM = 16;

/** The units of a `viewBox` mean nothing by themselves: a small one is enlarged, or whole pixels would bend its shape. */
function enlarged({ width, height }: SvgSize): SvgSize {
  let times = 1;
  while (Math.min(width, height) * times < SHAPE_KEPT_FROM && Math.max(width, height) * times < SIDE_MAX) times *= 10;
  return { width: width * times, height: height * times };
}

function exactSize(width: number | null, height: number | null, box: SvgSize | null): SvgSize | null {
  if (width !== null && height !== null) return { width, height };
  if (box === null) return null;
  if (width !== null) return { width, height: (width * box.height) / box.width };
  if (height !== null) return { width: (height * box.width) / box.height, height };
  return enlarged(box);
}

const whole = (side: number): number => Math.max(1, Math.round(side));

/** The size of a picture whose `svg` element has these attributes; null when they give none. */
export function sizeOfSvg(attributes: ReadonlyMap<string, string>): SvgSize | null {
  const box = viewBoxOf(attributes.get('viewBox'));
  const exact = exactSize(pixelsOf(attributes.get('width')), pixelsOf(attributes.get('height')), box);
  if (exact === null || !(Math.max(exact.width, exact.height) <= SIDE_MAX)) return null;
  return { width: whole(exact.width), height: whole(exact.height) };
}

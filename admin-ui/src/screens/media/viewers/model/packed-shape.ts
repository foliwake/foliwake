// What EXT_meshopt_compression allows a packed part to be. It is checked before memory is taken for what it unpacks to.
// https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Vendor/EXT_meshopt_compression/README.md
import { damaged } from './problem';

export interface PackedShape {
  /** Rows, and the bytes of each. */
  count: number;
  stride: number;
  mode: unknown;
  filter?: unknown;
}

type IsAllowed = (stride: number) => boolean;

const isCorner: IsAllowed = (stride) => stride === 2 || stride === 4;

/** The bytes a row may have, by mode. */
const STRIDES: ReadonlyMap<unknown, IsAllowed> = new Map<unknown, IsAllowed>([
  ['ATTRIBUTES', (stride) => stride >= 4 && stride <= 256 && stride % 4 === 0],
  ['TRIANGLES', isCorner],
  ['INDICES', isCorner],
]);

/** The same, by filter; only the properties of points have one. */
const FILTERED_STRIDES: ReadonlyMap<unknown, IsAllowed> = new Map<unknown, IsAllowed>([
  ['OCTAHEDRAL', (stride) => stride === 4 || stride === 8],
  ['QUATERNION', (stride) => stride === 8],
  ['EXPONENTIAL', () => true],
]);

function isFilterAllowed({ stride, mode, filter = 'NONE' }: PackedShape): boolean {
  if (filter === 'NONE') return true;
  return mode === 'ATTRIBUTES' && FILTERED_STRIDES.get(filter)?.(stride) === true;
}

/** The bytes it unpacks to. */
export function unpackedSize(shape: PackedShape): number {
  const { count, stride, mode } = shape;
  const isWhole = mode !== 'TRIANGLES' || count % 3 === 0;
  const isAllowed = STRIDES.get(mode)?.(stride) === true && isFilterAllowed(shape) && isWhole;
  const bytes = count * stride;
  if (!isAllowed || !Number.isSafeInteger(bytes)) throw damaged();
  return bytes;
}

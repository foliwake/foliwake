// The properties of points as EXT_meshopt_compression packs them (its mode ATTRIBUTES): in blocks of points, and in a
// block byte by byte of a point, each as the difference from the same byte of the point before.
// https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Vendor/EXT_meshopt_compression/README.md
import { PackedBytes, unzigzag } from './packed-bytes';
import { damaged } from './problem';

const HEADER = 0xa0;
const BLOCK_BYTES = 8192;
const BLOCK_POINTS_MAX = 256;
const STRIDE_MAX = 256;
const GROUP = 16;
const TAIL_MIN = 32;

/** Two bits for each of four groups, the lowest first. */
const modeOf = (modes: Uint8Array, group: number): number => (modes[group >>> 2]! >>> ((group & 3) * 2)) & 3;

/** 16 differences of `width` bits, the highest first; one with all its bits set stands for a whole byte that follows. */
function readNarrow(source: PackedBytes, width: number, into: Uint8Array): void {
  const packed = source.take((GROUP * width) / 8);
  const isInByte = (1 << width) - 1;
  const perByte = 8 / width;
  for (let i = 0; i < GROUP; i += 1) {
    const shift = 8 - width * ((i % perByte) + 1);
    const value = (packed[Math.floor(i / perByte)]! >>> shift) & isInByte;
    into[i] = value === isInByte ? source.next() : value;
  }
}

function readGroup(source: PackedBytes, mode: number, into: Uint8Array): void {
  if (mode === 0) into.fill(0);
  else if (mode === 3) into.set(source.take(GROUP));
  else readNarrow(source, mode * 2, into);
}

function readDifferences(source: PackedBytes, points: number, into: Uint8Array): void {
  const groups = Math.ceil(points / GROUP);
  const modes = source.take(Math.ceil(groups / 4));
  for (let group = 0; group < groups; group += 1) {
    readGroup(source, modeOf(modes, group), into.subarray(group * GROUP, (group + 1) * GROUP));
  }
}

export function unpackAttributes(target: Uint8Array, count: number, stride: number, bytes: Uint8Array): void {
  if (bytes[0] !== HEADER || stride === 0 || stride % 4 !== 0 || stride > STRIDE_MAX) throw damaged();
  const source = new PackedBytes(bytes, 1, bytes.length - Math.max(stride, TAIL_MIN));
  // The point before the first one stands at the end.
  const last = bytes.slice(bytes.length - stride);
  const block = Math.min(Math.floor(BLOCK_BYTES / stride / GROUP) * GROUP, BLOCK_POINTS_MAX);
  const differences = new Uint8Array(BLOCK_POINTS_MAX);
  for (let first = 0; first < count; first += block) {
    const points = Math.min(block, count - first);
    for (let byte = 0; byte < stride; byte += 1) {
      readDifferences(source, points, differences);
      let value = last[byte]!;
      for (let i = 0; i < points; i += 1) {
        value = (value + unzigzag(differences[i]!)) & 0xff;
        target[(first + i) * stride + byte] = value;
      }
      last[byte] = value;
    }
  }
  source.expectEnd();
}

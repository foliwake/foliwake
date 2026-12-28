// What EXT_meshopt_compression does to numbers before it packs them, taken back in place: directions, turns, and
// numbers with an exponent of their own.
// https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Vendor/EXT_meshopt_compression/README.md
import { damaged } from './problem';

const INT16_MAX = 32767;

function signedOf(target: Uint8Array, stride: number): Int8Array | Int16Array {
  if (stride === 4) return new Int8Array(target.buffer);
  if (stride === 8) return new Int16Array(target.buffer);
  throw damaged();
}

/** Directions, told by a point on an octahedron. */
function octahedral(target: Uint8Array, stride: number): void {
  const values = signedOf(target, stride);
  const most = stride === 4 ? 127 : INT16_MAX;
  for (let i = 0; i < values.length; i += 4) {
    const one = values[i + 2]!;
    let x = values[i]! / one;
    let y = values[i + 1]! / one;
    const z = 1 - Math.abs(x) - Math.abs(y);
    const fold = Math.max(-z, 0);
    x -= x >= 0 ? fold : -fold;
    y -= y >= 0 ? fold : -fold;
    const scale = most / Math.hypot(x, y, z);
    values[i] = Math.round(x * scale);
    values[i + 1] = Math.round(y * scale);
    values[i + 2] = Math.round(z * scale);
  }
}

/** Turns: three parts of a quaternion, and which one is missing because it is the largest. */
function quaternion(target: Uint8Array, stride: number): void {
  if (stride !== 8) throw damaged();
  const values = new Int16Array(target.buffer);
  for (let i = 0; i < values.length; i += 4) {
    const told = values[i + 3]!;
    const largest = told & 3;
    const scale = Math.SQRT1_2 / (told | 3);
    const x = values[i]! * scale;
    const y = values[i + 1]! * scale;
    const z = values[i + 2]! * scale;
    const w = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z));
    [w, x, y, z].forEach((part, n) => {
      values[i + ((largest + n) % 4)] = Math.round(part * INT16_MAX);
    });
  }
}

/** Numbers of 24 bits with an exponent of 8. */
function exponential(target: Uint8Array): void {
  const packed = new Int32Array(target.buffer);
  const values = new Float32Array(target.buffer);
  for (let i = 0; i < packed.length; i += 1) {
    const each = packed[i]!;
    values[i] = 2 ** (each >> 24) * ((each << 8) >> 8);
  }
}

export function unfilter(target: Uint8Array, stride: number, filter: string | undefined): void {
  switch (filter) {
    case undefined:
    case 'NONE':
      return;
    case 'OCTAHEDRAL':
      return octahedral(target, stride);
    case 'QUATERNION':
      return quaternion(target, stride);
    case 'EXPONENTIAL':
      return exponential(target);
    default:
      throw damaged();
  }
}

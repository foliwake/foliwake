// The decoder of EXT_meshopt_compression in the dashboard (admin-ui/src/screens/media/viewers/model/meshopt.ts) against
// the library that defines the format: what meshoptimizer packs is unpacked as its own decoder does it, and data that
// is cut or changed ends in an error or in other numbers, never in a loop.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { MeshoptEncoder } from 'meshoptimizer/encoder';

import { importSource } from './ts-source.js';

const { unpacked } = await importSource('screens/media/viewers/model/meshopt.ts');

/** The same numbers in every run. */
function randomFrom(seed) {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % below;
  };
}

/** Rows of bytes with small steps, large steps and rows that stay as they are, as real data has them. */
function rows(count, stride, random) {
  const bytes = new Uint8Array(count * stride);
  const steps = [1, 3, 14, 60, 256];
  for (let i = stride; i < bytes.length; i += 1) {
    const step = steps[Math.floor(i / stride / 40) % steps.length];
    bytes[i] = bytes[i - stride] + random(step);
  }
  return bytes;
}

/** A grid of squares: most triangles share edges, as in a real mesh. */
function gridTriangles(side) {
  const corners = [];
  for (let y = 0; y < side - 1; y += 1) {
    for (let x = 0; x < side - 1; x += 1) {
      const at = y * side + x;
      corners.push(at, at + 1, at + side, at + 1, at + side + 1, at + side);
    }
  }
  return corners;
}

const asBytes = (array) => new Uint8Array(array.buffer);
const cornersIn = (corners, stride) => asBytes(stride === 2 ? new Uint16Array(corners) : new Uint32Array(corners));

function theirs(count, stride, packed, mode, filter) {
  const target = new Uint8Array(count * stride);
  MeshoptDecoder.decodeGltfBuffer(target, count, stride, packed, mode, filter);
  return target;
}

function sameAsTheirs(count, stride, packed, mode, filter) {
  const ours = unpacked(count, stride, packed, mode, filter);
  assert.deepEqual(ours, theirs(count, stride, packed, mode, filter), `${mode} ${filter ?? ''} ${count} × ${stride}`);
  return ours;
}

describe('meshopt decoder', { timeout: 60_000 }, () => {
  before(async () => {
    await MeshoptEncoder.ready;
    await MeshoptDecoder.ready;
  });

  test('properties of points, of every size of row and number of rows', () => {
    const random = randomFrom(1);
    for (const stride of [4, 8, 12, 16, 32, 48, 64, 256]) {
      for (const count of [1, 15, 16, 17, 255, 256, 257, 1000]) {
        const bytes = rows(count, stride, random);
        const packed = MeshoptEncoder.encodeGltfBuffer(bytes, count, stride, 'ATTRIBUTES', 0);
        assert.deepEqual(sameAsTheirs(count, stride, packed, 'ATTRIBUTES'), bytes);
      }
    }
  });

  test('triangles with shared edges and without, in 16 and 32 bits', () => {
    const random = randomFrom(2);
    const scattered = Array.from({ length: 999 }, () => random(5000));
    for (const corners of [gridTriangles(30), scattered, [...gridTriangles(9), ...scattered], [0, 1, 2]]) {
      for (const stride of [2, 4]) {
        const packed = MeshoptEncoder.encodeGltfBuffer(cornersIn(corners, stride), corners.length, stride, 'TRIANGLES');
        sameAsTheirs(corners.length, stride, packed, 'TRIANGLES');
      }
    }
  });

  test('corners in a row', () => {
    const random = randomFrom(3);
    const corners = Array.from({ length: 777 }, (_, i) => (i % 5 === 0 ? random(60_000) : i));
    for (const stride of [2, 4]) {
      const bytes = cornersIn(corners, stride);
      const packed = MeshoptEncoder.encodeGltfBuffer(bytes, corners.length, stride, 'INDICES');
      assert.deepEqual(sameAsTheirs(corners.length, stride, packed, 'INDICES'), bytes);
    }
  });

  test('directions, turns and numbers with an exponent', () => {
    const random = randomFrom(4);
    const count = 400;
    const vectors = Array.from({ length: count }, () => {
      const vector = Array.from({ length: 4 }, () => random(2001) / 1000 - 1);
      const length = Math.hypot(...vector) || 1;
      return vector.map((each) => each / length);
    });
    const directions = vectors.map(([x, y, z, w]) => {
      const length = Math.hypot(x, y, z) || 1;
      return [x / length, y / length, z / length, w];
    });
    const filtered = [
      ['OCTAHEDRAL', 4, MeshoptEncoder.encodeFilterOct(new Float32Array(directions.flat()), count, 4, 8)],
      ['OCTAHEDRAL', 8, MeshoptEncoder.encodeFilterOct(new Float32Array(directions.flat()), count, 8, 12)],
      ['QUATERNION', 8, MeshoptEncoder.encodeFilterQuat(new Float32Array(vectors.flat()), count, 8, 14)],
      ['EXPONENTIAL', 16, MeshoptEncoder.encodeFilterExp(new Float32Array(vectors.flat()), count, 16, 20)],
    ];
    for (const [filter, stride, bytes] of filtered) {
      const packed = MeshoptEncoder.encodeGltfBuffer(bytes, count, stride, 'ATTRIBUTES', 0);
      // The library reckons in smaller floats, so a rounded number may be the next one.
      const View = filter === 'EXPONENTIAL' ? Float32Array : stride === 4 ? Int8Array : Int16Array;
      const ours = new View(unpacked(count, stride, packed, 'ATTRIBUTES', filter).buffer);
      const expected = new View(theirs(count, stride, packed, 'ATTRIBUTES', filter).buffer);
      ours.forEach((value, i) =>
        assert.ok(Math.abs(value - expected[i]) <= 1, `${filter} ${i}: ${value} ${expected[i]}`),
      );
      if (filter === 'EXPONENTIAL') assert.deepEqual(ours, expected);
    }
  });

  test('data that is cut or changed ends, and what is cut is refused', () => {
    const random = randomFrom(5);
    const corners = gridTriangles(12);
    const samples = [
      ['ATTRIBUTES', 300, 12, rows(300, 12, random)],
      ['TRIANGLES', corners.length, 2, cornersIn(corners, 2)],
      ['INDICES', corners.length, 4, cornersIn(corners, 4)],
    ];
    for (const [mode, count, stride, bytes] of samples) {
      const packed = MeshoptEncoder.encodeGltfBuffer(bytes, count, stride, mode, 0);
      for (const length of [0, 1, 4, 16, 20, packed.length - 1]) {
        assert.throws(() => unpacked(count, stride, packed.slice(0, length), mode), { name: 'ModelProblem' }, mode);
      }
      for (let round = 0; round < 300; round += 1) {
        const changed = packed.slice();
        changed[random(changed.length)] = random(256);
        try {
          assert.equal(unpacked(count, stride, changed, mode).length, count * stride);
        } catch (error) {
          assert.equal(error.name, 'ModelProblem', error.stack);
        }
      }
    }
  });

  test('a number that does not fit into 32 bits is refused', () => {
    const tail = [0, 0, 0, 0];
    const row = (last) => Uint8Array.from([0xd1, 0xff, 0xff, 0xff, 0xff, last, ...tail]);
    assert.equal(unpacked(1, 4, row(0x0f), 'INDICES').length, 4);
    for (const last of [0x10, 0x1f, 0x7f, 0xff]) {
      assert.throws(() => unpacked(1, 4, row(last), 'INDICES'), { name: 'ModelProblem' });
    }
  });

  test('what the format does not have is refused', () => {
    const packed = MeshoptEncoder.encodeGltfBuffer(rows(16, 4, randomFrom(6)), 16, 4, 'ATTRIBUTES', 0);
    const refused = { name: 'ModelProblem' };
    assert.throws(() => unpacked(16, 4, packed, 'OTHER'), refused);
    assert.throws(() => unpacked(16, 4, packed, 'ATTRIBUTES', 'OTHER'), refused);
    assert.throws(() => unpacked(16, 0, packed, 'ATTRIBUTES'), refused);
    assert.throws(() => unpacked(16, 3, packed, 'TRIANGLES'), refused);
    // Before memory is taken: this much cannot be had at all.
    assert.throws(() => unpacked(2 ** 50, 6, packed, 'ATTRIBUTES'), refused);
    assert.throws(() => unpacked(2 ** 52, 256, packed, 'ATTRIBUTES'), refused);
  });
});

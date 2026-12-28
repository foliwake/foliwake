// Unpacks EXT_meshopt_compression, in the form three.js asks for it. The decoder of meshoptimizer is WebAssembly, which
// the policy of the dashboard's pages does not let run (src/admin/server.ts); this one is plain code, slower and fast
// enough for the sizes that are shown here. It is tested against that library (test/admin-ui/model-meshopt.test.js).
// It is written from the specification of the extension and follows the steps of meshoptimizer's reference decoder
// (MIT License, Copyright (c) 2016-2026 Arseny Kapoulkine, https://github.com/zeux/meshoptimizer).
import { unpackedSize } from './packed-shape';
import { unpackAttributes } from './unpack-attributes';
import { unfilter } from './unpack-filters';
import { type Corners, unpackSequence, unpackTriangles } from './unpack-indices';

const cornersOf = (target: Uint8Array<ArrayBuffer>, stride: number): Corners =>
  stride === 2 ? new Uint16Array(target.buffer) : new Uint32Array(target.buffer);

/** `count` rows of `stride` bytes, in a buffer of their own. */
export function unpacked(
  count: number,
  stride: number,
  source: Uint8Array,
  mode: string,
  filter?: string,
): Uint8Array<ArrayBuffer> {
  const target = new Uint8Array(unpackedSize({ count, stride, mode, filter }));
  if (mode === 'TRIANGLES') unpackTriangles(cornersOf(target, stride), source);
  else if (mode === 'INDICES') unpackSequence(cornersOf(target, stride), source);
  else {
    unpackAttributes(target, count, stride, source);
    unfilter(target, stride, filter);
  }
  return target;
}

export const meshoptDecoder = {
  supported: true,
  ready: Promise.resolve(),
  decodeGltfBufferAsync: async (...packed: Parameters<typeof unpacked>) => unpacked(...packed),
};

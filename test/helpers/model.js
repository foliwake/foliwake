// Small 3D models (.glb) made in memory: a box in one of the ways a file can hold it, and files that are wrong in one
// way each. Nothing here is read from a file, so a test says itself what is in its model.
import { MeshoptEncoder } from 'meshoptimizer/encoder';

const FLOAT = 5126;
const UINT16 = 5123;
const INT16 = 5122;
const INT8 = 5120;

/** The six sides of a box: the axis each looks along, with the two axes of its plane so that it is seen from outside. */
const SIDES = [
  { out: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
  { out: [-1, 0, 0], u: [0, 0, 1], v: [0, 1, 0] },
  { out: [0, 1, 0], u: [0, 0, 1], v: [1, 0, 0] },
  { out: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1] },
  { out: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
  { out: [0, 0, -1], u: [0, 1, 0], v: [1, 0, 0] },
];
const AROUND = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, 1],
];

/** 24 corners of a box from -1 to 1, each with the direction of its side; 12 triangles. */
function boxGeometry() {
  const corners = SIDES.flatMap(({ out, u, v }) => AROUND.map(([a, b]) => out.map((o, i) => o + a * u[i] + b * v[i])));
  const directions = SIDES.flatMap(({ out }) => AROUND.map(() => out));
  const indices = SIDES.flatMap((_, side) => [0, 1, 2, 0, 2, 3].map((corner) => side * 4 + corner));
  return { corners, directions, indices: new Uint16Array(indices) };
}

const bytesOf = (array) => Buffer.from(array.buffer, array.byteOffset, array.byteLength);
const padTo4 = (bytes, fill) => Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4, fill)]);

/** A GLB of any description and bytes; `stated` is the size its header claims. */
export function glb(description, binary = Buffer.alloc(0), { stated, version = 2 } = {}) {
  const json = padTo4(Buffer.from(typeof description === 'string' ? description : JSON.stringify(description)), ' ');
  const chunk = (type, bytes) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(bytes.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, bytes]);
  };
  const body = Buffer.concat([chunk('JSON', json), chunk('BIN\0', padTo4(binary, 0))]);
  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'latin1');
  header.writeUInt32LE(version, 4);
  header.writeUInt32LE(stated ?? header.length + body.length, 8);
  return Buffer.concat([header, body]);
}

/** Puts parts one after another, each from a multiple of four. */
function laidOut(parts) {
  let at = 0;
  const places = parts.map((bytes) => {
    const place = { byteOffset: at, byteLength: bytes.length };
    at += Math.ceil(bytes.length / 4) * 4;
    return place;
  });
  return { places, binary: Buffer.concat(parts.map((bytes) => padTo4(bytes, 0))) };
}

const accessor = (bufferView, componentType, count, type, more = {}) => ({
  bufferView,
  componentType,
  count,
  type,
  ...more,
});

const describe = (more) => ({
  asset: { version: '2.0' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0 }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
  materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.1, 1], metallicFactor: 0 } }],
  ...more,
});

/** The description and the bytes of a box of `size` metres, for a test that changes one of its fields. */
export function boxParts(size = [2, 1, 4]) {
  const { corners, directions, indices } = boxGeometry();
  const scaled = corners.map((corner) => corner.map((each, i) => (each * size[i]) / 2));
  const half = size.map((each) => each / 2);
  const lists = [new Float32Array(scaled.flat()), new Float32Array(directions.flat()), indices];
  const { places, binary } = laidOut(lists.map(bytesOf));
  const description = describe({
    buffers: [{ byteLength: binary.length }],
    bufferViews: places.map((place) => ({ buffer: 0, ...place })),
    accessors: [
      accessor(0, FLOAT, corners.length, 'VEC3', { min: half.map((each) => -each), max: half }),
      accessor(1, FLOAT, corners.length, 'VEC3'),
      accessor(2, UINT16, indices.length, 'SCALAR'),
    ],
  });
  return { description, binary };
}

export function boxModel(size) {
  const { description, binary } = boxParts(size);
  return glb(description, binary);
}

const packed = (bytes, count, byteStride, mode, filter) => ({
  bytes: Buffer.from(MeshoptEncoder.encodeGltfBuffer(bytes, count, byteStride, mode, 0)),
  unpackedSize: count * byteStride,
  view: { count, byteStride, mode, ...(filter ? { filter } : {}) },
});

/** The same box as exporters pack it: small whole numbers (KHR_mesh_quantization) in EXT_meshopt_compression. */
export async function packedBoxModel(size = [2, 1, 4]) {
  await MeshoptEncoder.ready;
  const { corners, directions, indices } = boxGeometry();
  const places = new Int16Array(corners.flatMap((corner) => [...corner.map((each) => each * 32767), 0]));
  const turned = new Float32Array(directions.flatMap((direction) => [...direction, 0]));
  const count = corners.length;
  const parts = [
    packed(new Uint8Array(places.buffer), count, 8, 'ATTRIBUTES'),
    packed(MeshoptEncoder.encodeFilterOct(turned, count, 4, 8), count, 4, 'ATTRIBUTES', 'OCTAHEDRAL'),
    packed(new Uint8Array(indices.buffer), indices.length, 2, 'TRIANGLES'),
  ];
  const { places: held, binary } = laidOut(parts.map(({ bytes }) => bytes));
  const meant = laidOut(parts.map(({ unpackedSize }) => Buffer.alloc(unpackedSize)));
  const fallback = { EXT_meshopt_compression: { fallback: true } };
  const extensions = ['EXT_meshopt_compression', 'KHR_mesh_quantization'];
  const description = describe({
    extensionsUsed: extensions,
    extensionsRequired: extensions,
    nodes: [{ mesh: 0, scale: size.map((each) => each / 2) }],
    buffers: [{ byteLength: binary.length }, { byteLength: meant.binary.length, extensions: fallback }],
    bufferViews: parts.map(({ view }, i) => ({
      buffer: 1,
      ...meant.places[i],
      ...(view.mode === 'ATTRIBUTES' ? { byteStride: view.byteStride } : {}),
      extensions: { EXT_meshopt_compression: { buffer: 0, ...held[i], ...view } },
    })),
    accessors: [
      accessor(0, INT16, count, 'VEC3', {
        normalized: true,
        min: [-32767, -32767, -32767],
        max: [32767, 32767, 32767],
      }),
      accessor(1, INT8, count, 'VEC3', { normalized: true }),
      accessor(2, UINT16, indices.length, 'SCALAR'),
    ],
  });
  return glb(description, binary);
}

/** A box with a picture on it. */
export function picturedBox(picture, image = { mimeType: 'image/png' }) {
  const { description, binary } = boxParts();
  const views = [...description.bufferViews, { buffer: 0, byteOffset: binary.length, byteLength: picture.length }];
  const withPicture = {
    ...description,
    bufferViews: views,
    images: [{ bufferView: views.length - 1, ...image }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 } }],
  };
  return glb(withPicture, Buffer.concat([binary, picture]));
}

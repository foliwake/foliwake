// How large a model may be to be looked at in the dashboard. A small file can ask for a lot of memory and of the
// graphics card, so what it unpacks to is counted before anything is unpacked.

/** The file itself; a larger one is only downloaded. */
export const MODEL_MAX_BYTES = 50_000_000;

export const MODEL_LIMITS = {
  /** The description inside the file. */
  jsonBytes: 16_000_000,
  /** Points, faces and their properties, unpacked. */
  unpackedBytes: 512_000_000,
  /** Corners that are drawn: three for a triangle, counted again for every copy of a mesh. */
  corners: 30_000_000,
  /** Pieces that are drawn one by one. */
  parts: 20_000,
  nodes: 50_000,
  /** Nodes in nodes. */
  depth: 500,
  joints: 50_000,
  /** One picture on a surface, in pixels. */
  textureSide: 8192,
  /** All of them together: eight pictures of 4096 × 4096. */
  texturePixels: 8 * 4096 * 4096,
} as const;

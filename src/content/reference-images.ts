// The extensions an image of a reference table may have (references.ts): SVG and the raster formats. A published
// reference image keeps its extension in the store (`media/<sha256><ext>`), so the inspector's key grammar reads
// this table too.
export const REFERENCE_IMAGE_EXTENSIONS: readonly string[] = Object.freeze([
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.avif',
  '.gif',
]);

// The image types git-markdown offers as media, by file extension: for images in the commit and
// for images in the Drive art folder alike (Drive's own mimeType is not trusted: uploads are often
// application/octet-stream; the engine decodes every image in its media pipeline).

/** @type {Readonly<Record<string, string>>} */
export const MEDIA_TYPES = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
});

/** What to do about an image of another type. */
export const MEDIA_TYPES_FIX = `Use one of: ${Object.keys(MEDIA_TYPES).join(', ')}.`;

/**
 * The media type of a path by its extension (case-insensitive), or undefined.
 * @param {string} relative
 */
export function mediaTypeOf(relative) {
  const name = relative.slice(relative.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? undefined : MEDIA_TYPES[name.slice(dot).toLowerCase()];
}

// Shared constants of the content generator (contract content-components.md).

export const HTML_CONTRACT = 2;

/** The `authoring` values of front matter and of site.yaml. */
export const AUTHORING_DIALECTS: readonly string[] = Object.freeze(['blocks-v1', 'blocks-v2', 'blocks-v3']);

/**
 * The page shell's language (`<html lang>`, code release shell.json and the
 * dev server) when a page has no `lang`. Generated text that depends on the
 * language (the question card) uses the same fallback.
 */
export const SHELL_LANG = 'en';

// §2.3 / §11.9 — final reserved URL prefixes.
export const RESERVED_PREFIXES: readonly string[] = Object.freeze([
  '/media',
  '/components',
  '/scripts',
  '/styles',
  '/_dev',
  '/code',
  '/_preview',
  // Inline reference tables and their images (content-components.md §3.7), served by `dev` from the working folder.
  '/references',
  '/editor',
]);

// §5.2 rule 5 — allowed raster extensions (lowercase) and their media types.
export const IMAGE_CONTENT_TYPES = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
} as const);

/** An allowed raster extension: lowercase, with the dot. */
export type ImageExtension = keyof typeof IMAGE_CONTENT_TYPES;

export const IMAGE_EXTENSIONS: readonly ImageExtension[] = Object.freeze(Object.keys(IMAGE_CONTENT_TYPES) as ImageExtension[]); // the keys of the object above

/** Whether `extension` is one of IMAGE_EXTENSIONS (same test as `IMAGE_EXTENSIONS.includes`). */
export function isImageExtension(extension: string): extension is ImageExtension {
  const extensions: readonly string[] = IMAGE_EXTENSIONS;
  return extensions.includes(extension);
}

// §2.1 — a source file over 1 MiB is rejected.
export const MAX_FILE_BYTES = 1024 * 1024;

// §2.2 — page id rule.
export const ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const ID_MAX_LENGTH = 64;

// §2.3 — normalized page path rule: segments of lower-case letters and digits,
// joined by single `-` or `_` (never first, last or doubled).
export const PATH_PATTERN = /^(?:\/|(?:\/[a-z0-9]+(?:[-_][a-z0-9]+)*)+)$/;
export const PATH_MAX_LENGTH = 200;

// §2.2 — page field names (open front matter keys, `entry.metadata.fields`), also
// the names of index properties that read them (query.yaml).
export const PAGE_FIELD_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
export const PAGE_FIELD_NAME_MAX_LENGTH = 32;

// §6 — `lang` values that may become `class="language-<lang>"`.
export const CODE_LANG_PATTERN = /^[A-Za-z0-9_+-]+$/;

// §5.1 — allowed link schemes (lowercase, without the colon).
export const ALLOWED_LINK_SCHEMES: readonly string[] = Object.freeze(['http', 'https', 'mailto', 'tel']);

// §4.1 — component names.
export const COMPONENT_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

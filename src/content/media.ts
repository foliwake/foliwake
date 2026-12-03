// Local image references (§5.2), local media URL mapping and the rules the
// local server uses to serve /media/<path>.

import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { IMAGE_CONTENT_TYPES, IMAGE_EXTENSIONS, isImageExtension } from '@foliwake/release-formats/constants';

import { isArtReference, resolveArtReference } from './art-keys.js';

/** A rejected image reference: a stable code and its diagnostic text. */
/** Fixes for the media provider's codes (§5.2 limits). */
export const IMAGE_FIXES: Readonly<Partial<Record<string, string>>> = {
  CONTENT_IMAGE_TOO_LARGE: 'Use an image of at most 20 MiB and 40 megapixels; scale it down before adding it.',
  CONTENT_IMAGE_DECODE: 'Re-export the image from an image editor; the file is damaged or its content does not match its extension.',
};

export interface ImageReferenceFailure {
  ok: false;
  code: string;
  message: string;
  fix: string;
}

/** An accepted local image: its real path, media type and content-root-relative source. */
export interface ResolvedImage {
  ok: true;
  absolutePath: string;
  contentType: string;
  source: string;
}

export type ImageReferenceCheck = ResolvedImage | ImageReferenceFailure;

/** Options of checkImageReference / imageReferencePath. */
export interface ImageReferenceInput {
  contentRoot: string;
  /** Absolute path of the Markdown file. */
  sourceFile: string;
  reference: string;
  /** The page's country (`country` field): which variant an `art:` key resolves to (art-keys.ts). */
  country?: string | null;
  /** The folder whose `_art/` an `art:` key resolves in (art-keys.ts artRootOf); absent: `contentRoot`. */
  artRoot?: string | undefined;
}

export type MediaFileResolution = { ok: true; absolutePath: string; contentType: string } | { ok: false; code: string };

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** '/media/' + each content-root-relative segment percent-encoded. */
export function localMediaUrl(contentRootRelativePath: unknown): string {
  return `/media/${String(contentRootRelativePath).split('/').map(encodeURIComponent).join('/')}`;
}

function fail(code: string, message: string, fix: string): ImageReferenceFailure {
  return { ok: false, code, message, fix };
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

const TYPE_FIX = `Use one of: ${IMAGE_EXTENSIONS.join(', ')}.`;

/**
 * Shared checks once a reference has become content-root-relative segments:
 * hidden segments, extension, real path confinement, exact case, regular file.
 */
async function checkSegments(contentRoot: string, segments: readonly string[], label: string): Promise<ImageReferenceCheck> {
  if (segments.some((segment) => segment.startsWith('.'))) {
    return fail('CONTENT_IMAGE_PATH', `Image path ${label} contains a hidden file or directory.`, 'Move the image out of hidden folders (names starting with `.`).');
  }
  const extension = path.extname(segments[segments.length - 1]).toLowerCase();
  if (extension && !isImageExtension(extension)) {
    return fail('CONTENT_IMAGE_TYPE', `Image type "${extension}" is not supported for ${label}.`, TYPE_FIX);
  }

  const lexical = path.join(contentRoot, ...segments);
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = await realpath(contentRoot);
  } catch {
    return fail('CONTENT_IMAGE_NOT_FOUND', `Image ${label} was not found (the content root is not readable).`, 'Check that the content folder exists.');
  }
  try {
    realTarget = await realpath(lexical);
  } catch {
    return fail('CONTENT_IMAGE_NOT_FOUND', `Image ${label} was not found.`, 'Check the file name, its folder and its exact letter case.');
  }
  if (!isInside(realRoot, realTarget)) {
    return fail('CONTENT_IMAGE_OUTSIDE_ROOT', `Image ${label} resolves outside the content folder.`, 'Keep images inside the content folder; symbolic links must not point outside it.');
  }

  // Exact on-disk case for every segment, even on case-insensitive filesystems.
  let directory = contentRoot;
  for (const segment of segments) {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch {
      return fail('CONTENT_IMAGE_NOT_FOUND', `Image ${label} was not found.`, 'Check the file name, its folder and its exact letter case.');
    }
    if (!entries.includes(segment)) {
      const near = entries.find((entry) => entry.toLowerCase() === segment.toLowerCase());
      return fail(
        'CONTENT_IMAGE_NOT_FOUND',
        `Image ${label} was not found${near ? ` (the name on disk is "${near}")` : ''}.`,
        near ? `Match the exact letter case: "${near}".` : 'Check the file name, its folder and its exact letter case.',
      );
    }
    directory = path.join(directory, segment);
  }

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(realTarget);
  } catch {
    return fail('CONTENT_IMAGE_NOT_FOUND', `Image ${label} was not found.`, 'Check the file name and its folder.');
  }
  if (!info.isFile()) {
    return fail('CONTENT_IMAGE_NOT_FOUND', `Image ${label} is not a file.`, 'Point to an image file, not a folder.');
  }
  if (!extension || !isImageExtension(extension)) { // a non-empty extension is an image extension here (checked above)
    return fail('CONTENT_IMAGE_TYPE', `Image ${label} has no file extension.`, TYPE_FIX);
  }
  return { ok: true, absolutePath: realTarget, contentType: IMAGE_CONTENT_TYPES[extension], source: segments.join('/') };
}

/**
 * Validates an author image reference (hero `image.src` or Markdown image): a path relative to the page,
 * or an art key (`art:<key>`, art-keys.ts) resolved by the page's country.
 *
 * `sourceFile` is the absolute path of the Markdown file.
 */
export async function checkImageReference(input: ImageReferenceInput): Promise<ImageReferenceCheck> {
  const { contentRoot, sourceFile, reference } = input;
  const shown = JSON.stringify(reference);
  if (reference.trim() === '') {
    return fail('CONTENT_IMAGE_PATH', 'Image path is empty.', 'Write a path relative to this file, e.g. `./images/road.jpg`.');
  }
  if (CONTROL.test(reference)) {
    return fail('CONTENT_IMAGE_PATH', `Image path ${shown} contains control characters.`, 'Remove tabs, line breaks and control characters from the path.');
  }
  if (isArtReference(reference)) {
    const art = { contentRoot, artRoot: input.artRoot ?? contentRoot, reference, country: input.country ?? null };
    return resolveArtReference(art, (segments, label) => checkSegments(contentRoot, segments, label));
  }
  if (SCHEME.test(reference.trim()) || reference.startsWith('//')) {
    return fail(
      'CONTENT_IMAGE_PATH',
      `Image path ${shown} is a URL; remote and inline images are not supported.`,
      'Copy the image into the content folder and use a path relative to this file, e.g. `./images/road.jpg`.',
    );
  }
  if (reference.startsWith('/') || reference.startsWith('\\')) {
    const contentRelativeDir = path.relative(contentRoot, path.dirname(sourceFile)).split(path.sep).join('/');
    let suggestion = path.posix.relative(contentRelativeDir || '.', reference.replace(/^[/\\]+/, ''));
    if (!suggestion.startsWith('.')) suggestion = `./${suggestion}`;
    return fail('CONTENT_IMAGE_PATH', `Image path ${shown} must be relative to this file.`, `Use a path relative to this file, e.g. \`${suggestion}\`.`);
  }
  if (/[?#]/.test(reference)) {
    return fail('CONTENT_IMAGE_PATH', `Image path ${shown} must not contain a query or fragment.`, 'Remove the `?…` or `#…` part.');
  }
  if (reference.includes('\\')) {
    return fail('CONTENT_IMAGE_PATH', `Image path ${shown} contains a backslash.`, 'Use `/` to separate folders.');
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(reference);
  } catch {
    return fail('CONTENT_IMAGE_PATH', `Image path ${shown} has invalid percent-encoding.`, 'Write the file name without `%` escapes.');
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return fail('CONTENT_IMAGE_PATH', `Image path ${shown} contains a forbidden character.`, 'Use plain file and folder names separated by `/`.');
  }

  const lexical = path.resolve(path.dirname(sourceFile), decoded);
  if (!isInside(contentRoot, lexical)) {
    return fail('CONTENT_IMAGE_OUTSIDE_ROOT', `Image path ${shown} points outside the content folder.`, 'Keep images inside the content folder.');
  }
  const relative = path.relative(contentRoot, lexical);
  if (relative === '' || decoded.endsWith('/')) {
    return fail('CONTENT_IMAGE_NOT_FOUND', `Image path ${shown} is a folder, not a file.`, 'Point to an image file, e.g. `./images/road.jpg`.');
  }
  return checkSegments(contentRoot, relative.split(path.sep), shown);
}

/**
 * Lexical form of an author image reference: the content-root-relative path
 * `checkImageReference` would resolve to, or null when the reference is
 * unusable. Reads nothing from disk (used to list the images of pages that
 * are not rendered, e.g. `renderPages: () => false`).
 */
export function imageReferencePath({ contentRoot, sourceFile, reference }: ImageReferenceInput): string | null {
  if (typeof reference !== 'string' || reference.trim() === '' || CONTROL.test(reference)) return null;
  if (SCHEME.test(reference.trim()) || reference.startsWith('/') || reference.startsWith('\\') || /[?#\\]/.test(reference)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(reference);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.endsWith('/')) return null;
  const lexical = path.resolve(path.dirname(sourceFile), decoded);
  if (!isInside(contentRoot, lexical)) return null;
  const relative = path.relative(contentRoot, lexical);
  if (relative === '') return null;
  const segments = relative.split(path.sep);
  if (segments.some((segment) => segment.startsWith('.'))) return null;
  if (!isImageExtension(path.extname(segments[segments.length - 1]).toLowerCase())) return null;
  return segments.join('/');
}

/**
 * §5.2 rules for serving /media/<relativePath> locally. `relativePath` is the
 * already percent-decoded path below /media/, with `/` separators.
 *
 */
export async function resolveMediaFile({ contentRoot, relativePath }: { contentRoot: string; relativePath: unknown }): Promise<MediaFileResolution> {
  if (typeof relativePath !== 'string' || relativePath === '' || CONTROL.test(relativePath) || relativePath.includes('\\')) {
    return { ok: false, code: 'CONTENT_IMAGE_PATH' };
  }
  if (relativePath.startsWith('/') || SCHEME.test(relativePath)) {
    return { ok: false, code: 'CONTENT_IMAGE_PATH' };
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { ok: false, code: 'CONTENT_IMAGE_PATH' };
  }
  const result = await checkSegments(contentRoot, segments, JSON.stringify(relativePath));
  if (!result.ok) return { ok: false, code: result.code };
  return { ok: true, absolutePath: result.absolutePath, contentType: result.contentType };
}

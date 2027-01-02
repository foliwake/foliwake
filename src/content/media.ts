// Local image references (§5.2), local media URL mapping and the rules the
// local server uses to serve /media/<path>.

import path from 'node:path';
import { CODE_ASSET_TYPES } from '@foliwake/release-formats/code-files';
import { IMAGE_EXTENSIONS, isImageExtension } from '@foliwake/release-formats/constants';

import type { FolderNames } from '../shared/folder-names.js';
import { isArtReference, resolveArtReference } from './art-keys.js';
import {
  CONTROL,
  CONTROL_FIX,
  ENCODING_FIX,
  type FileProblem,
  type LexicalProblem,
  SCHEME,
  findExactFile,
  relativeSegments,
} from './local-path.js';

/** A rejected image reference: a stable code and its diagnostic text. */
/** Fixes for the media provider's codes (§5.2 limits). */
export const IMAGE_FIXES: Readonly<Partial<Record<string, string>>> = {
  CONTENT_IMAGE_TOO_LARGE:
    'Scale the image down or compress it to fit the limit in the message (at most 40 megapixels).',
  CONTENT_IMAGE_DECODE:
    'Re-export the image from an image editor; the file is damaged or its content does not match its extension.',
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
  /** The folders this build has listed already (local-path.ts findExactFile). */
  names?: FolderNames | undefined;
}

export type MediaFileResolution = { ok: true; absolutePath: string; contentType: string } | { ok: false; code: string };

/** '/media/' + each content-root-relative segment percent-encoded. */
export function localMediaUrl(contentRootRelativePath: unknown): string {
  return `/media/${String(contentRootRelativePath).split('/').map(encodeURIComponent).join('/')}`;
}

function fail(code: string, message: string, fix: string): ImageReferenceFailure {
  return { ok: false, code, message, fix };
}

const TYPE_FIX = `Use one of: ${IMAGE_EXTENSIONS.join(', ')}.`;
const SVG_FIX = `An SVG is shown from Media: add it there and write \`asset:<path>\`. Beside a page, ${TYPE_FIX.toLowerCase()}`;
const CASE_FIX = 'Check the file name, its folder and its exact letter case.';

/**
 * Shared checks once a reference has become content-root-relative segments:
 * hidden segments, extension, real path confinement, exact case, regular file.
 */
async function checkSegments(
  contentRoot: string,
  segments: readonly string[],
  label: string,
  names?: FolderNames,
  isTaken: (extension: string) => boolean = isImageExtension,
): Promise<ImageReferenceCheck> {
  if (segments.some((segment) => segment.startsWith('.'))) {
    return fail(
      'CONTENT_IMAGE_PATH',
      `Image path ${label} contains a hidden file or directory.`,
      'Move the image out of hidden folders (names starting with `.`).',
    );
  }
  const extension = path.extname(segments[segments.length - 1]).toLowerCase();
  if (extension && !isTaken(extension)) {
    const fix = extension === '.svg' ? SVG_FIX : TYPE_FIX;
    return fail('CONTENT_IMAGE_TYPE', `Image type "${extension}" is not supported for ${label}.`, fix);
  }
  const found = await findExactFile(contentRoot, segments, names);
  if (!found.ok) return fileFailure(found, label);
  if (!extension) {
    return fail('CONTENT_IMAGE_TYPE', `Image ${label} has no file extension.`, TYPE_FIX);
  }
  return {
    ok: true,
    absolutePath: found.realPath,
    contentType: CODE_ASSET_TYPES[extension] ?? 'application/octet-stream',
    source: segments.join('/'),
  };
}

// The words for a file the segments do not name (local-path.ts findExactFile).
function fileFailure(found: FileProblem, label: string): ImageReferenceFailure {
  switch (found.problem) {
    case 'root':
      return fail(
        'CONTENT_IMAGE_NOT_FOUND',
        `Image ${label} was not found (the content root is not readable).`,
        'Check that the content folder exists.',
      );
    case 'outside':
      return fail(
        'CONTENT_IMAGE_OUTSIDE_ROOT',
        `Image ${label} resolves outside the content folder.`,
        'Keep images inside the content folder; symbolic links must not point outside it.',
      );
    case 'gone':
      return fail('CONTENT_IMAGE_NOT_FOUND', `Image ${label} was not found.`, 'Check the file name and its folder.');
    case 'not-file':
      return fail('CONTENT_IMAGE_NOT_FOUND', `Image ${label} is not a file.`, 'Point to an image file, not a folder.');
    case 'missing': {
      const { near } = found;
      if (!near) return fail('CONTENT_IMAGE_NOT_FOUND', `Image ${label} was not found.`, CASE_FIX);
      return fail(
        'CONTENT_IMAGE_NOT_FOUND',
        `Image ${label} was not found (the name on disk is "${near}").`,
        `Match the exact letter case: "${near}".`,
      );
    }
  }
}

/**
 * Validates an author image reference (hero `image.src` or Markdown image): a path relative to the page,
 * or an art key (`art:<key>`, art-keys.ts) resolved by the page's country.
 *
 * `sourceFile` is the absolute path of the Markdown file.
 */
export async function checkImageReference(input: ImageReferenceInput): Promise<ImageReferenceCheck> {
  const { contentRoot, sourceFile, reference, names } = input;
  const shown = JSON.stringify(reference);
  if (reference.trim() === '') {
    return fail(
      'CONTENT_IMAGE_PATH',
      'Image path is empty.',
      'Write a path relative to this file, e.g. `./images/road.jpg`.',
    );
  }
  if (CONTROL.test(reference)) return controlFailure(shown);
  if (isArtReference(reference)) {
    const art = { contentRoot, artRoot: input.artRoot ?? contentRoot, reference, country: input.country ?? null };
    return resolveArtReference(art, (segments, label) => checkSegments(contentRoot, segments, label, names));
  }
  const lexical = relativeSegments(contentRoot, sourceFile, reference);
  if (!lexical.ok) return lexicalFailure(lexical, shown);
  return checkSegments(contentRoot, lexical.segments, shown, names);
}

function controlFailure(shown: string): ImageReferenceFailure {
  return fail('CONTENT_IMAGE_PATH', `Image path ${shown} contains control characters.`, CONTROL_FIX);
}

// The words for a reference that is not a usable relative path (empty: checked above).
function lexicalFailure(lexical: LexicalProblem, shown: string): ImageReferenceFailure {
  switch (lexical.problem) {
    case 'control':
      return controlFailure(shown);
    case 'url':
      return fail(
        'CONTENT_IMAGE_PATH',
        `Image path ${shown} is a URL; remote and inline images are not supported.`,
        'Copy the image into the content folder and use a path relative to this file, e.g. `./images/road.jpg`.',
      );
    case 'absolute':
      return fail(
        'CONTENT_IMAGE_PATH',
        `Image path ${shown} must be relative to this file.`,
        `Use a path relative to this file, e.g. \`${lexical.suggestion}\`.`,
      );
    case 'query':
      return fail(
        'CONTENT_IMAGE_PATH',
        `Image path ${shown} must not contain a query or fragment.`,
        'Remove the `?…` or `#…` part.',
      );
    case 'backslash':
      return fail('CONTENT_IMAGE_PATH', `Image path ${shown} contains a backslash.`, 'Use `/` to separate folders.');
    case 'encoding':
      return fail('CONTENT_IMAGE_PATH', `Image path ${shown} has invalid percent-encoding.`, ENCODING_FIX);
    case 'outside':
      return fail(
        'CONTENT_IMAGE_OUTSIDE_ROOT',
        `Image path ${shown} points outside the content folder.`,
        'Keep images inside the content folder.',
      );
    case 'folder':
      return fail(
        'CONTENT_IMAGE_NOT_FOUND',
        `Image path ${shown} is a folder, not a file.`,
        'Point to an image file, e.g. `./images/road.jpg`.',
      );
    default:
      return fail(
        'CONTENT_IMAGE_PATH',
        `Image path ${shown} contains a forbidden character.`,
        'Use plain file and folder names separated by `/`.',
      );
  }
}

/**
 * Lexical form of an author image reference: the content-root-relative path
 * `checkImageReference` would resolve to, or null when the reference is
 * unusable. Reads nothing from disk (used to list the images of pages that
 * are not rendered, e.g. `renderPages: () => false`).
 */
export function imageReferencePath({ contentRoot, sourceFile, reference }: ImageReferenceInput): string | null {
  if (typeof reference !== 'string') return null;
  const lexical = relativeSegments(contentRoot, sourceFile, reference);
  if (!lexical.ok) return null;
  const { segments } = lexical;
  if (segments.some((segment) => segment.startsWith('.'))) return null;
  if (!isImageExtension(path.extname(segments[segments.length - 1]).toLowerCase())) return null;
  return segments.join('/');
}

/**
 * §5.2 rules for serving /media/<relativePath> locally. `relativePath` is the
 * already percent-decoded path below /media/, with `/` separators.
 * `isTaken`: which extensions the folder may have; by default those of a picture beside a page.
 */
export async function resolveMediaFile({
  contentRoot,
  relativePath,
  names,
  isTaken,
}: {
  contentRoot: string;
  relativePath: unknown;
  names?: FolderNames | undefined;
  isTaken?: ((extension: string) => boolean) | undefined;
}): Promise<MediaFileResolution> {
  if (
    typeof relativePath !== 'string' ||
    relativePath === '' ||
    CONTROL.test(relativePath) ||
    relativePath.includes('\\')
  ) {
    return { ok: false, code: 'CONTENT_IMAGE_PATH' };
  }
  if (relativePath.startsWith('/') || SCHEME.test(relativePath)) {
    return { ok: false, code: 'CONTENT_IMAGE_PATH' };
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { ok: false, code: 'CONTENT_IMAGE_PATH' };
  }
  const result = await checkSegments(contentRoot, segments, JSON.stringify(relativePath), names, isTaken);
  if (!result.ok) return { ok: false, code: result.code };
  return { ok: true, absolutePath: result.absolutePath, contentType: result.contentType };
}

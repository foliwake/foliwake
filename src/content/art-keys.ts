// Art keys: a stable image reference by meaning, `![alt](art:watering/can-near-bed)`, instead of a relative
// path that breaks when a lesson folder or the picture store is reorganised.
//
// A key resolves inside the page's source root (the content root itself, or `<source-id>/` of a combined
// multi-source root), in the reserved folder `_art/`, by the page's country (its `country` field, from the
// source's mappings or the front matter):
//
//   _art/<country>/<key>.<ext>   a country-specific picture (label designs, markings, text), when there is one
//   _art/default/<key>.<ext>     the shared picture every country uses otherwise
//
// The files get there from a source that knows the key's Drive file (git-markdown with `driveImages`: its art
// manifests) or from `foliwake art pull` for local work; any source may also hold them as plain files. The key
// carries no extension: exactly one supported image file per key and variant is allowed. From `_art/` on, the
// picture is an ordinary local image (checks, media pipeline, /media/<sha256>).
import { IMAGE_EXTENSIONS } from '@foliwake/release-formats/constants';
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import type { ImageReferenceCheck } from './media.js';

export const ART_SCHEME = 'art:';
/** The reserved folder of resolved art keys, at the content root. */
export const ART_FOLDER = '_art';
export const ART_DEFAULT_VARIANT = 'default';
/** A key: lower-case words with `-` or `_`, up to 10 `/`-separated levels, at most 200 characters. */
export const ART_KEY = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*){0,9}$/;
const MAX_KEY = 200;
/** A country variant: a lower-case country code. */
export const ART_VARIANT = /^[a-z]{2,3}$/;

const KEY_FIX = 'Write an art key like `art:watering/can-near-bed` (lower-case words, `-`, `_` and `/`).';
const MISSING_FIX =
  'Add the key to the art manifest (or check its spelling); locally, run `foliwake art pull` to fetch the pictures.';

type Check = (segments: readonly string[], label: string) => Promise<ImageReferenceCheck>;

const failure = (code: string, message: string, fix: string): ImageReferenceCheck => ({
  ok: false,
  code,
  message,
  fix,
});

/** Whether a reference is an art key reference (`art:…`), valid or not. */
export const isArtReference = (reference: string): boolean => reference.trim().startsWith(ART_SCHEME);

/** The key of an `art:` reference, or null when it is not a valid one. */
export function artKeyOf(reference: string): string | null {
  if (!isArtReference(reference)) return null;
  const key = reference.trim().slice(ART_SCHEME.length);
  return key.length <= MAX_KEY && ART_KEY.test(key) ? key : null;
}

/** The variants a page looks in, in order: its country (when it is a valid code), then `default`. */
export function artVariantsOf(country: string | null | undefined): string[] {
  const own = typeof country === 'string' && ART_VARIANT.test(country) ? [country] : [];
  return [...own, ART_DEFAULT_VARIANT];
}

/** The content-root-relative file of a key in one variant, with its extension. */
export const artFileOf = (variant: string, key: string, extension: string): string =>
  `${ART_FOLDER}/${variant}/${key}${extension}`;

/**
 * The folder whose `_art/` a page's keys resolve in: its source's folder `<source-id>/` in a combined
 * multi-source root (`sourceRoots`: the source IDs of that root), else the content root itself.
 */
export function artRootOf(contentRoot: string, sourceRoots: readonly string[] | null, source: string): string {
  const owner = sourceRoots?.find((id) => source.startsWith(`${id}/`));
  return owner === undefined ? contentRoot : path.join(contentRoot, owner);
}

/** The supported image files of a key in one variant that exist (lexically, without following links). */
async function filesOf(artRoot: string, variant: string, key: string): Promise<string[]> {
  const found: string[] = [];
  for (const extension of IMAGE_EXTENSIONS) {
    const relative = artFileOf(variant, key, extension);
    const exists = await lstat(path.join(artRoot, ...relative.split('/'))).then(
      () => true,
      () => false,
    );
    if (exists) found.push(relative);
  }
  return found;
}

/** What resolveArtReference needs: the content root, the page's art root (artRootOf), the reference, the country. */
export interface ArtReferenceInput {
  contentRoot: string;
  /** The folder whose `_art/` the key resolves in (artRootOf): `contentRoot` or a folder below it. */
  artRoot: string;
  reference: string;
  country: string | null;
}

/**
 * Resolves `art:<key>` for a page of `country`: the first variant that has the key in `<artRoot>/_art/`,
 * checked like any local image by `check` (content-root-relative segments). An unknown key is
 * CONTENT_IMAGE_NOT_FOUND, two files for one key CONTENT_IMAGE_PATH.
 */
export async function resolveArtReference(
  { contentRoot, artRoot, reference, country }: ArtReferenceInput,
  check: Check,
): Promise<ImageReferenceCheck> {
  const shown = JSON.stringify(reference);
  const key = artKeyOf(reference);
  if (key === null) return failure('CONTENT_IMAGE_PATH', `Image reference ${shown} is not a valid art key.`, KEY_FIX);
  const variants = artVariantsOf(country);
  const base = path
    .relative(contentRoot, artRoot)
    .split(path.sep)
    .filter((segment) => segment !== '');
  for (const variant of variants) {
    const files = await filesOf(artRoot, variant, key);
    if (files.length > 1) {
      const message = `Art key ${shown} has ${files.length} files in ${ART_FOLDER}/${variant}/ (${files.join(', ')}).`;
      return failure('CONTENT_IMAGE_PATH', message, 'Keep one image file per art key and country.');
    }
    const [file] = files;
    if (file !== undefined) return check([...base, ...file.split('/')], shown);
  }
  const where = variants.map((v) => `${ART_FOLDER}/${v}/`).join(' or ');
  return failure('CONTENT_IMAGE_NOT_FOUND', `Art key ${shown} is unknown: no picture in ${where}.`, MISSING_FIX);
}

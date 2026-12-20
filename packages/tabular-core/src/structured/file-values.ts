// The values of `file` and `url` fields (docs/contracts/structured-content.md §2.3, §5.3, §5.4). A file value is a
// relative path: under `collections/<name>/` of the site code for a picture with `"from": "code"`, else beside the
// table. SVG runs code in a browser, so it is taken from site code only: an SVG beside a content table is refused.
import type { ModelField } from './model-field.js';

/** Extensions of a picture shipped with site code: the image types code releases serve. */
export const CODE_PICTURE_EXTENSIONS: readonly string[] = Object.freeze([
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.avif',
  '.gif',
]);

/** Characters of a file value: at most 512. */
export const FILE_VALUE_CHARS = 512;

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._ -]{0,127}$/;

/**
 * A URL value: a site path (`/…`, not `//…`) or an `https:` address, without white space, a control character or a
 * backslash: a browser drops controls, so a value with one would mean another link than it shows.
 */
const URL_VALUE = /^(\/(?!\/)|https:\/\/)[^\s\\\u0000-\u001f\u007f-\u009f]*$/;

/** The lowercase extension of a path, with its dot; '' without one. */
export function extensionOf(value: string): string {
  return /\.[A-Za-z0-9]+$/.exec(value)?.[0].toLowerCase() ?? '';
}

/** True for a relative path of plain names: no leading `/`, no `.`, `..` or hidden segment, no backslash or `:`. */
export function isRelativeFilePath(value: string): boolean {
  if (value.length === 0 || [...value].length > FILE_VALUE_CHARS) return false;
  return value.split('/').every((segment) => SEGMENT.test(segment));
}

/** Why a `file` value is refused, or null. */
export function fileValueProblem(field: ModelField, value: string): string | null {
  if (!isRelativeFilePath(value)) return 'not a relative file path of plain names (no "/" at the start, no "..")';
  const extension = extensionOf(value);
  if (field.file?.fromCode === true) {
    if (CODE_PICTURE_EXTENSIONS.includes(extension)) return null;
    return `not a picture of site code (${CODE_PICTURE_EXTENSIONS.join(', ')})`;
  }
  if (extension === '.svg') return 'an SVG picture ships with the site code: give the field "from": "code"';
  return null;
}

/** Why a `url` value is refused, or null. */
export function urlValueProblem(value: string): string | null {
  return URL_VALUE.test(value) ? null : 'not a site path ("/…") or an https: address';
}

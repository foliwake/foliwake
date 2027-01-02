// The rules every registry entry keeps (src/files/kinds.ts), checked when the registry loads: an engine with a
// broken registry does not start. An extension or alias is in one format of one kind; nothing a browser runs or
// renders as a page is ever a kind, nor is the storage format of files that are only downloaded; a data format has the type and delivery of the shared table that origins
// read; a default is at most its ceiling; a kind checked whole in memory has a ceiling a whole read can hold; a format
// checked whole in pieces (`stream`) says how; a kind origins deliver is of the `media` key class, an image original of
// the `private` one (key-class.ts).
import { DATA_FILE_FORMATS } from '@foliwake/release-formats/data-files';
import { DOWNLOAD_ONLY_EXTENSION } from '@foliwake/release-formats/download-only';
import { isDeepStrictEqual } from 'node:util';

import type { FileFormat, FileKind } from './kinds.js';
import { WHOLE_VALIDATION_MAX } from './limits.js';

/**
 * Never a kind or a format: types a browser or an operating system runs or renders as a page, and the format of files
 * of the media catalog that are only downloaded: a page cannot link one as a data file, and no upload takes one. The
 * one exception is an SVG as a picture (`PICTURE_ONLY`).
 */
export const NEVER_KIND_EXTENSIONS: readonly string[] = Object.freeze([
  ...['.html', '.htm', '.xhtml', '.svg', '.svgz', '.xml', '.js', '.mjs', '.cjs', '.wasm'],
  ...['.exe', '.dmg', '.apk', '.sh', '.bat', '.cmd', '.jar', '.msi', '.app'],
  DOWNLOAD_ONLY_EXTENSION,
]);

/** A picture, whose check refuses what a browser could run (svg/rules.ts); never a data file, which is not looked at. */
const PICTURE_ONLY = '.svg';

const extensionsOf = (format: FileFormat): string[] => [format.ext, ...(format.aliases ?? [])];

function extensionProblems(kinds: readonly FileKind[]): string[] {
  const all = kinds.flatMap((kind) => kind.formats.flatMap(extensionsOf));
  const twice = all.filter((extension, i) => all.indexOf(extension) !== i);
  const badShape = all.filter((extension) => !/^\.[a-z0-9]+$/.test(extension));
  const ofPictures = kinds.filter((kind) => kind.variants).flatMap((kind) => kind.formats.flatMap(extensionsOf));
  const isPicture = (extension: string) => extension === PICTURE_ONLY && ofPictures.includes(extension);
  const never = all.filter((extension) => NEVER_KIND_EXTENSIONS.includes(extension) && !isPicture(extension));
  return [
    ...twice.map((extension) => `${extension} is in two formats`),
    ...badShape.map((extension) => `${extension} is not a lowercase extension with the dot`),
    ...never.map((extension) => `${extension} can never be a kind`),
  ];
}

// A data format serves what origins serve: the shared table's type and the kind's delivery.
function sharedTableProblems(kind: FileKind): string[] {
  if (kind.variants) return [];
  return kind.formats.flatMap((format) => {
    const shared = DATA_FILE_FORMATS[format.ext];
    if (shared === undefined) return [`${format.ext} has no row in DATA_FILE_FORMATS`];
    const problems: string[] = [];
    if (shared.type !== format.contentType) problems.push(`${format.ext} has another type than the shared table`);
    if (!isDeepStrictEqual(shared.delivery, kind.delivery)) problems.push(`${format.ext} is delivered unlike its kind`);
    if (format.aliases?.length) problems.push(`${format.ext}: a data format has no aliases (origins key by ext)`);
    return problems;
  });
}

function sizeProblems(kind: FileKind): string[] {
  const problems: string[] = [];
  const isBytes = (value: number) => Number.isSafeInteger(value) && value > 0;
  if (!isBytes(kind.maxBytes) || !isBytes(kind.ceilingBytes)) problems.push('sizes must be positive integers');
  if (kind.maxBytes > kind.ceilingBytes) problems.push('the default is over the ceiling');
  const checkedWhole = kind.formats.some((format) => format.validate === 'whole');
  if (checkedWhole && kind.ceilingBytes > WHOLE_VALIDATION_MAX)
    problems.push('a whole check over WHOLE_VALIDATION_MAX');
  return problems.map((problem) => `${kind.id}: ${problem}`);
}

function headProblems(kind: FileKind): string[] {
  const heads = kind.formats.filter((format) => format.validate === 'head' || format.validate === 'stream');
  return heads
    .filter((format) => !Number.isSafeInteger(format.headBytes) || (format.headBytes ?? 0) < 1)
    .map((format) => `${format.ext}: a head check names its headBytes`);
}

// A `stream` format has the whole check its head check stands for, and no other format has one nobody runs.
function streamProblems(kind: FileKind): string[] {
  return kind.formats
    .filter((format) => (format.validate === 'stream') !== (format.checkWhole !== undefined))
    .map((format) => `${format.ext}: a stream format, and only one, has checkWhole`);
}

// What origins deliver as a data file is `media`; the originals the image pipeline re-encodes are never delivered.
function keyClassProblems(kind: FileKind): string[] {
  const expected = kind.variants ? 'private' : 'media';
  return kind.keyClass === expected ? [] : [`${kind.id}: its key class must be ${expected}`];
}

/** Every broken rule of these registry entries; empty when they keep them all. */
export function registryProblems(kinds: readonly FileKind[]): string[] {
  const ids = kinds.map((kind) => kind.id);
  const sameIds = ids.filter((id, i) => ids.indexOf(id) !== i).map((id) => `kind ${id} is listed twice`);
  const perKind = kinds.flatMap((kind) => [
    ...sharedTableProblems(kind),
    ...sizeProblems(kind),
    ...headProblems(kind),
    ...streamProblems(kind),
    ...keyClassProblems(kind),
  ]);
  return [...sameIds, ...extensionProblems(kinds), ...perKind];
}

/** Throws when the registry breaks a rule: a programming error, found when the engine loads. */
export function assertRegistry(kinds: readonly FileKind[]): void {
  const problems = registryProblems(kinds);
  if (problems.length > 0) throw new Error(`kinds registry: ${problems.join('; ')}`);
}

// Data links (`[Army](./data/troops.geojson)`): on a site with the `files` setting, a link with a path
// relative to the page whose file extension a kind of the registry takes (src/files/kinds.ts) names a data
// file. Its path follows the image rules (src/content/local-path.ts); its own words and codes are CONTENT_DATA_*.
import path from 'node:path';

import { type DataSettings, type FileKind, dataExtensionsOf, kindFor, kindForAny } from '../files/kinds.js';
import { pointerPathOf } from '../files/pointer.js';
import type { FolderNames } from '../shared/folder-names.js';
import {
  CONTROL_FIX,
  ENCODING_FIX,
  type FileProblem,
  type LexicalProblem,
  SCHEME,
  findExactFile,
  relativeSegments,
} from './local-path.js';

export interface DataReferenceInput {
  contentRoot: string;
  /** Absolute path of the Markdown file. */
  sourceFile: string;
  reference: string;
  settings: DataSettings;
  /** The folders this build has listed already (local-path.ts findExactFile). */
  names?: FolderNames | undefined;
}

export interface DataReferenceFailure {
  ok: false;
  code:
    'CONTENT_DATA_PATH' | 'CONTENT_DATA_OUTSIDE_ROOT' | 'CONTENT_DATA_NOT_FOUND' | 'CONTENT_DATA_IS_COLLECTION_INPUT';
  message: string;
  fix: string;
}

/** An accepted data file: its content-root-relative path, real path, size and kind. */
export interface ResolvedDataFile {
  ok: true;
  source: string;
  absolutePath: string;
  size: number;
  extension: string;
  kind: FileKind;
}

export type DataReferenceCheck = ResolvedDataFile | DataReferenceFailure;

const NOT_FOUND_FIX = 'Check the file name, its folder and its exact letter case.';

/** The lowercase extension of a link's path (its query and fragment left out), with the dot. */
function linkExtension(url: string): string {
  const pathPart = url.split(/[?#]/, 1)[0] ?? '';
  return path.posix.extname(pathPart).toLowerCase();
}

/** Whether a link names a data file: a relative path (no scheme, not a root path) with a handled extension. */
export function isDataLink(url: string, settings: DataSettings | null): boolean {
  return kindFor(relativeExtension(url), settings) !== null;
}

/** The kind of a data file a link names when this site does not take that kind; null for any other link. */
export function kindNotAllowed(url: string, settings: DataSettings | null): FileKind | null {
  const extension = relativeExtension(url);
  return kindFor(extension, settings) === null ? kindForAny(extension) : null;
}

// The extension of a link that is a relative path; '' for any other link, which no kind takes.
function relativeExtension(url: string): string {
  const trimmed = url.trim();
  const isRelative = trimmed !== '' && !SCHEME.test(trimmed) && !/^[/\\]/.test(trimmed);
  return isRelative ? linkExtension(trimmed) : '';
}

/**
 * Lexical form of a data link: the content-root-relative path checkDataReference would resolve, or null when the
 * link is not a usable data link. Reads nothing from disk (sources use it to offer the file).
 */
export function dataReferencePath(input: Omit<DataReferenceInput, 'settings'>, settings: DataSettings): string | null {
  const { contentRoot, sourceFile, reference } = input;
  if (!isDataLink(reference, settings)) return null;
  const lexical = relativeSegments(contentRoot, sourceFile, reference);
  if (!lexical.ok || lexical.segments.some((segment) => segment.startsWith('.'))) return null;
  return lexical.segments.join('/');
}

function fail(code: DataReferenceFailure['code'], message: string, fix: string): DataReferenceFailure {
  return { ok: false, code, message, fix };
}

/**
 * Checks a data link of a page: the path rules, then a regular file inside the content folder, exact case: its
 * pointer file `<path>.ptr` (file-layer §4, rule 1; then `absolutePath` and `size` are the pointer's), else the file.
 */
export async function checkDataReference(input: DataReferenceInput): Promise<DataReferenceCheck> {
  const { contentRoot, sourceFile, reference, settings, names } = input;
  const shown = JSON.stringify(reference);
  const kind = kindFor(linkExtension(reference), settings);
  if (kind === null)
    return fail('CONTENT_DATA_PATH', `${shown} is not a data file this site takes.`, typeFix(settings));
  const lexical = relativeSegments(contentRoot, sourceFile, reference);
  if (!lexical.ok) return lexicalFailure(lexical, shown);
  const { segments } = lexical;
  if (segments.some((segment) => segment.startsWith('.'))) {
    const fix = 'Move the file out of hidden folders (names starting with `.`).';
    return fail('CONTENT_DATA_PATH', `Data file path ${shown} contains a hidden file or folder.`, fix);
  }
  const source = segments.join('/');
  if (settings.reservedRoots?.some((root) => source.toLowerCase().startsWith(`${root.toLowerCase()}/`))) {
    return fail(
      'CONTENT_DATA_IS_COLLECTION_INPUT',
      `${shown} belongs to a private collection document folder.`,
      'Link to a public file outside the collection folder.',
    );
  }
  if (settings.reserved?.includes(source)) return collectionInput(shown);
  const extension = linkExtension(source);
  const pointer = await findExactFile(contentRoot, pointerPathOf(source).split('/'), names);
  if (pointer.ok) return { ok: true, source, absolutePath: pointer.realPath, size: pointer.size, extension, kind };
  const found = await findExactFile(contentRoot, segments, names);
  if (!found.ok) return fileFailure(found, shown);
  return { ok: true, source, absolutePath: found.realPath, size: found.size, extension, kind };
}

// A collection's input table is private (structured-content.md §5.3): it is never a data file of a page.
function collectionInput(shown: string): DataReferenceFailure {
  const message = `${shown} is the private table of a collection; a page cannot link it as a data file.`;
  const fix = 'Declare an output of the collection with the fields to publish, or link another file.';
  return fail('CONTENT_DATA_IS_COLLECTION_INPUT', message, fix);
}

function typeFix(settings: DataSettings): string {
  const allowed = dataExtensionsOf(settings).join(', ');
  return `Link a file of one of these types: ${allowed}.`;
}

function lexicalFailure(lexical: LexicalProblem, shown: string): DataReferenceFailure {
  const pathProblem = (what: string, fix: string) => fail('CONTENT_DATA_PATH', `Data file path ${shown} ${what}.`, fix);
  switch (lexical.problem) {
    case 'outside':
      return fail(
        'CONTENT_DATA_OUTSIDE_ROOT',
        `Data file ${shown} points outside the content folder.`,
        'Keep data files inside the content folder.',
      );
    case 'query':
      return pathProblem('must not contain a query or fragment', 'Remove the `?…` or `#…` part.');
    case 'backslash':
      return pathProblem('contains a backslash', 'Use `/` to separate folders.');
    case 'encoding':
      return pathProblem('has invalid percent-encoding', ENCODING_FIX);
    case 'control':
      return pathProblem('contains control characters', CONTROL_FIX);
    case 'absolute':
      return pathProblem(
        'must be relative to this file',
        `Use a path relative to this file, e.g. \`${lexical.suggestion}\`.`,
      );
    default:
      return pathProblem(
        'is not a path to a file',
        'Write a path relative to this file, e.g. `./data/troops.geojson`.',
      );
  }
}

function fileFailure(found: FileProblem, shown: string): DataReferenceFailure {
  switch (found.problem) {
    case 'outside': {
      const fix = 'Keep data files inside the content folder; symbolic links must not point outside it.';
      return fail('CONTENT_DATA_OUTSIDE_ROOT', `Data file ${shown} resolves outside the content folder.`, fix);
    }
    case 'not-file':
      return fail('CONTENT_DATA_NOT_FOUND', `Data file ${shown} is not a file.`, 'Point to a data file, not a folder.');
    case 'root':
      return fail(
        'CONTENT_DATA_NOT_FOUND',
        `Data file ${shown} was not found (the content folder cannot be read).`,
        'Check that the content folder exists.',
      );
    case 'missing':
      if (found.near) {
        const message = `Data file ${shown} was not found (the name on disk is "${found.near}").`;
        return fail('CONTENT_DATA_NOT_FOUND', message, `Match the exact letter case: "${found.near}".`);
      }
      return fail('CONTENT_DATA_NOT_FOUND', `Data file ${shown} was not found.`, NOT_FOUND_FIX);
    default:
      return fail('CONTENT_DATA_NOT_FOUND', `Data file ${shown} was not found.`, NOT_FOUND_FIX);
  }
}

// Removes local filesystem paths from a message before it leaves the engine.
// Shared by the dashboard's operation messages (src/admin/operations.ts) and core's answers (src/core/).
import os from 'node:os';
import { splitAtUrls, userinfoMasker } from './url-schemes.js';

// Review 2 P3-B: every absolute filesystem path is scrubbed (POSIX, Windows
// drive paths, `file://` URLs); URLs (`https://host/path`) and relative text
// are kept (credentials in a URL are masked). A site page path (`path /docs/a`, `owns /docs/, /guides/`) is
// kept unless it starts at a well-known filesystem root.
const POSIX_PATH = /(^|[\s"'`(=,;[{<])(\/(?!\/)[^\s"'`()<>]+)/g;
const WINDOWS_PATH = /(^|[\s"'`(=,;[{<])([A-Za-z]:[\\/][^\s"'`()<>]*)/g;
const maskUserinfo = userinfoMasker(`[^\\s/@"'\`()<>]`, '***@');
const FILE_URL = /\bfile:\/\/[^\s"'`()<>]*/gi;
const FILESYSTEM_ROOTS = new Set([
  'Users',
  'home',
  'private',
  'tmp',
  'var',
  'root',
  'Volumes',
  'opt',
  'srv',
  'mnt',
  'etc',
  'workspace',
  'app',
  'data',
  'usr',
  'run',
  'bin',
  'sbin',
  'lib',
  'lib64',
  'dev',
  'proc',
  'sys',
  'boot',
  'media',
  'nix',
  'snap',
  'Library',
  'System',
  'Applications',
  'cores',
  'Windows',
]);
// A word after which a page path is kept: `path /docs/a`, `paths /a`, `owns /docs/, /guides/`.
const PAGE_PATH_WORD = /\b(?:paths?|owns)/gi;
const BLANK = /\s/;
const LIST_ITEM_END = /[\s,()]/;

/** The end of the run of blanks at `at`, or null when no blank stands there. */
function blanksEnd(text: string, at: number): number | null {
  let end = at;
  while (end < text.length && BLANK.test(text[end])) end += 1;
  return end > at ? end : null;
}

/** The positions after `owns` and after each `/path,` of its list where a listed page path may start. */
function listStarts(text: string, from: number, starts: Set<number>, walked: Set<number>): void {
  for (let at = blanksEnd(text, from); at !== null && !walked.has(at);) {
    walked.add(at);
    starts.add(at);
    if (text[at] !== '/') return;
    let end = at + 1;
    while (end < text.length && !LIST_ITEM_END.test(text[end])) end += 1;
    if (text[end] !== ',') return;
    at = blanksEnd(text, end + 1);
  }
}

// Where a page path may start: right after the blanks that follow `path`, `paths`, `owns` or a listed
// `/path,` of `owns`. One pass over the text. Testing the text before each path with an end-anchored
// pattern instead was quadratic in a message of many paths (and an `owns` list was read again each time).
function pagePathStarts(text: string): Set<number> {
  const starts = new Set<number>();
  const walked = new Set<number>();
  for (const word of text.matchAll(PAGE_PATH_WORD)) {
    const end = word.index + word[0].length;
    if (word[0].toLowerCase() === 'owns') listStarts(text, end, starts, walked);
    else {
      const at = blanksEnd(text, end);
      if (at !== null) starts.add(at);
    }
  }
  return starts;
}

const PATH_LABEL = '<path>';

// A file system error names its paths in quotes at its end: `ENOENT: …, open '/a b'`, `ENOSPC: …, copyfile '/a b' ->
// '/c d'`. They may hold blanks and brackets, where the patterns for free text stop. Bounded, so that a long message
// is read in linear time.
const ERROR_PATHS =
  /\b(E[A-Z0-9]{2,20}: [^'\n]{1,120}?, \w{1,20} )'([^\n]{0,4096}?)'(?: -> '([^\n]{0,4096}?)')?(?=[\s.,;:)\]]|$)/g;
const ABSOLUTE = /^(?:~?\/|[A-Za-z]:[\\/]|\\\\)/;
const CUT_SHORT = /[\s"'`()<>]/;

/** The absolute paths in file system errors, whole; `only`: which of them (default all). */
function hideErrorPaths(text: string, only: (path: string) => boolean = () => true): string {
  const quoted = (name: string): string => `'${ABSOLUTE.test(name) && only(name) ? PATH_LABEL : name}'`;
  return text.replace(ERROR_PATHS, (_match, error: string, from: string, to: string | undefined) =>
    to === undefined ? `${error}${quoted(from)}` : `${error}${quoted(from)} -> ${quoted(to)}`,
  );
}

const scrubbed = (full: string): string => `<path>/${full.split(/[\\/]/).filter(Boolean).at(-1) ?? ''}`;

/** Removes local filesystem paths (site, state, home and temp directories, any other absolute path) from a message. */
export function withoutPaths(
  message: string,
  site?: { codeRoot?: string | undefined; stateDir?: string | undefined } | null,
): string {
  let out = message;
  const known: Array<[string | undefined, string]> = [
    [site?.stateDir, '<state>'],
    [site?.codeRoot, '<site>'],
    [os.tmpdir(), '<tmp>'],
    [os.homedir(), '~'],
  ];
  for (const [dir, label] of known) if (dir && dir.length > 1) out = out.split(dir).join(label);
  out = maskUserinfo(hideErrorPaths(out, (name) => CUT_SHORT.test(name)));
  out = out.replace(FILE_URL, (url) => `file://${scrubbed(url.slice('file://'.length))}`);
  out = out.replace(WINDOWS_PATH, (_m, lead: string, full: string) => `${lead}${scrubbed(full)}`);
  const pagePaths = pagePathStarts(out);
  return out.replace(POSIX_PATH, (match: string, lead: string, full: string, offset: number) => {
    const root = full.split('/')[1] ?? '';
    if (!FILESYSTEM_ROOTS.has(root) && pagePaths.has(offset + lead.length)) return match;
    return `${lead}${scrubbed(full)}`;
  });
}

// A URL is kept whole (splitAtUrls). In the patterns below, the last character of a path is not
// sentence punctuation: `/write,` keeps its comma. A `/` right after a letter or digit of
// any script is inside a relative path (`Уход за грядками/1. Очерёдность/ru.md`, a source
// path the author knows), not the start of an absolute one: `\p{L}\p{N}`, not ASCII `\w`.
const ANY_POSIX_PATH = /(?<![\p{L}\p{N}\p{M}_.\-/~])~?\/(?!\/)[^\s"'`()<>]*[^\s"'`()<>,.;:!?]/gu;
const ANY_WINDOWS_PATH = /(?<![\p{L}\p{N}\p{M}])[A-Za-z]:(?:\\|\/(?!\/))(?:[^\s"'`()<>]*[^\s"'`()<>,.;:!?])?/gu;
const UNC_PATH = /\\\\[^\s"'`()<>]*[^\s"'`()<>,.;:!?]/g;

function maskedUrl(url: string): string {
  return /^file:/i.test(url) ? PATH_LABEL : maskUserinfo(url);
}

// Known directories go first, because they may hold spaces. Another path with
// spaces is best effort: only its part before the first space is recognised,
// except in a file system error, which quotes it.
function textWithoutPaths(text: string, dirs: ReadonlyArray<string | undefined>): string {
  let out = hideErrorPaths(text);
  for (const dir of [...dirs, os.tmpdir(), os.homedir()])
    if (dir && dir.length > 1) out = out.split(dir).join(PATH_LABEL);
  out = out.replace(UNC_PATH, PATH_LABEL).replace(ANY_WINDOWS_PATH, PATH_LABEL).replace(ANY_POSIX_PATH, PATH_LABEL);
  return out.replace(/(?:<path>)+/g, PATH_LABEL);
}

/**
 * The stricter form for answers that leave the installation (src/core/). In free
 * text a page path cannot be told from a filesystem path, so any absolute path
 * becomes `<path>`, also after a colon (`local:/srv/x`). URLs stay whole, with
 * credentials masked; relative paths stay.
 */
export function withoutAbsolutePaths(message: string, dirs: ReadonlyArray<string | undefined> = []): string {
  // split() with a capture group: odd positions are the URLs.
  return splitAtUrls(message)
    .map((part, i) => (i % 2 === 1 ? maskedUrl(part) : textWithoutPaths(part, dirs)))
    .join('');
}

/** What follows a hidden folder: the rest of the path in it. */
const REST_OF_PATH = /(?:<path>)+(?:[\\/][^\s"'`()<>]*)?/g;

/**
 * For texts that name pages by their path (`/articles/a`) and leave the installation: the known folders, the paths of
 * file system errors, and paths that start at a well-known filesystem root become `<path>`. Any other path stays,
 * because it may be a page.
 */
export function withoutServerPaths(message: string, dirs: ReadonlyArray<string | undefined>): string {
  const known = [...dirs, os.tmpdir(), os.homedir()].filter(
    (dir): dir is string => dir !== undefined && dir.length > 1,
  );
  let out = hideErrorPaths(message);
  for (const dir of known.sort((a, b) => b.length - a.length)) out = out.split(dir).join(PATH_LABEL);
  out = out.replace(FILE_URL, PATH_LABEL).replace(WINDOWS_PATH, (_match, lead: string) => `${lead}${PATH_LABEL}`);
  out = out.replace(POSIX_PATH, (match: string, lead: string, full: string) =>
    FILESYSTEM_ROOTS.has(full.split('/')[1] ?? '') ? `${lead}${PATH_LABEL}` : match,
  );
  return out.replace(REST_OF_PATH, PATH_LABEL);
}

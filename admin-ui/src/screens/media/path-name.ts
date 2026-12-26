// The path of a picture: folders and a name, `a-z 0-9 _ -`, joined by `/`, without a file extension. The server has the
// last word (src/catalog/rules/values.ts isPath); this one answers while a person types.
const SEGMENT = /^[a-z0-9][a-z0-9_-]*$/;
const PATH_MAX = 200;
const SEGMENTS_MAX = 10;

/** Why a path cannot be used; null when it can. */
export function pathProblem(path: string): string | null {
  if (path === '') return 'Enter a path.';
  if (path.length > PATH_MAX) return `A path has at most ${PATH_MAX} characters.`;
  const segments = path.split('/');
  if (segments.length > SEGMENTS_MAX) return `A path has at most ${SEGMENTS_MAX} parts.`;
  if (segments.every((segment) => SEGMENT.test(segment))) return null;
  return 'Use lower-case letters a-z, digits, "-" and "_", with "/" between folders and no file extension.';
}

/** The name of a file without its extension. */
export const stemOf = (fileName: string): string => fileName.replace(/\.[^.]*$/, '') || fileName;

/** The extension of a file, lower case, without the dot; '' for none. */
export const extensionOf = (fileName: string): string => /\.([^.]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? '';

/** A usable name from a file's: accents dropped, everything else that is not allowed becomes "-". */
export function nameFromFile(fileName: string): string {
  const plain = stemOf(fileName).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  const name = plain.replace(/[^a-z0-9_]+/g, '-').replace(/^[-_]+|-+$/g, '');
  return name.slice(0, 80) || 'picture';
}

export const joinPath = (folder: string, name: string): string => (folder === '' ? name : `${folder}/${name}`);

/** The folder of a path; '' at the top. */
export const folderOf = (path: string): string => path.split('/').slice(0, -1).join('/');

export const nameOf = (path: string): string => path.split('/').at(-1) ?? path;

/** `name`, or `name-2`, `name-3` … until `isFree`. */
export function freeName(name: string, isFree: (name: string) => boolean): string {
  let free = name;
  for (let n = 2; !isFree(free); n += 1) free = `${name}-${n}`;
  return free;
}

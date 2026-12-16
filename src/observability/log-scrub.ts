// The site's private values and folders out of a line of the log. The log stays on the server, for its operator: an
// error of the file system keeps its words here, which an answer of core leaves out (src/core/scrub.ts).
import type { SitePrivateValues } from '../core/runtime.js';
import { withoutAbsolutePaths } from '../shared/without-paths.js';

const HIDDEN = '<hidden>';

const longestFirst = (values: ReadonlyArray<string | null | undefined>): string[] =>
  values.filter((value): value is string => Boolean(value)).sort((a, b) => b.length - a.length);

/** The longest go first: an address contains its bucket, a source root can lie in the code root. */
export function logScrubberFor({ codeRoot, stateDir, roots = [], words }: SitePrivateValues): (text: string) => string {
  const hidden = longestFirst(words);
  const folders = longestFirst([stateDir, codeRoot, ...roots]);
  return (text) => {
    const open = hidden.reduce((out, word) => out.split(word).join(HIDDEN), text);
    return withoutAbsolutePaths(open, folders);
  };
}

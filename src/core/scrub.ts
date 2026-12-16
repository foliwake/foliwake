// Keeps a site's private values out of the free text core passes on.
import { withoutAbsolutePaths } from '../shared/without-paths.js';
import type { SitePrivateValues } from './runtime.js';

const HIDDEN = '<hidden>';

export type Scrub = (text: string) => string;

/**
 * A scrubber for one site's values and every absolute path, page paths included: in free
 * text the two cannot be told apart, so an answer carries a page's identity in its own fields.
 * The longest go first: an address contains its bucket, a source root can lie in the code root.
 */
export function scrubberFor({ codeRoot, stateDir, roots = [], words }: SitePrivateValues): Scrub {
  const hidden = words.filter((word): word is string => Boolean(word)).sort((a, b) => b.length - a.length);
  const dirs = [stateDir, codeRoot, ...roots].filter((dir): dir is string => Boolean(dir)).sort((a, b) => b.length - a.length);
  return (text) => {
    let out = text;
    for (const word of hidden) out = out.split(word).join(HIDDEN);
    return withoutAbsolutePaths(out, dirs);
  };
}

/** For answers that stay on this computer (CoreRuntime.answersStayLocal): the site's private words only, paths kept. */
export function localScrubberFor({ words }: SitePrivateValues): Scrub {
  const hidden = words.filter((word): word is string => Boolean(word)).sort((a, b) => b.length - a.length);
  return (text) => hidden.reduce((out, word) => out.split(word).join(HIDDEN), text);
}

/**
 * For a field that holds one upstream name (a document path, a title, an editor's name): the
 * site's values and folders hidden, but not every text that looks like a path, which such a
 * field is by nature.
 */
export function fieldScrubberFor({ codeRoot, stateDir, roots = [], words }: SitePrivateValues): Scrub {
  const values = [...words, stateDir, codeRoot, ...roots].filter((value): value is string => Boolean(value));
  const hidden = values.sort((a, b) => b.length - a.length);
  return (text) => hidden.reduce((out, value) => out.split(value).join(HIDDEN), text);
}

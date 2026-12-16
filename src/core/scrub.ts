// Keeps a site's private values out of the free text core passes on.
import { logHiddenError } from '../observability/hidden-errors.js';
import { logScrubberFor } from '../observability/log-scrub.js';
import { withoutSystemErrors } from '../shared/system-errors.js';
import type { SitePrivateValues } from './runtime.js';

const HIDDEN = '<hidden>';

export type Scrub = (text: string) => string;

/**
 * A scrubber for one site's values and every absolute path, page paths included: in free
 * text the two cannot be told apart, so an answer carries a page's identity in its own fields.
 * An error of the file system is told by its code first, before any other rule; its words go to the log.
 */
export function scrubberFor(values: SitePrivateValues): Scrub {
  const scrub = logScrubberFor(values);
  return (text) => {
    const told = withoutSystemErrors(text);
    if (told !== text) logHiddenError(scrub(text));
    return scrub(told);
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

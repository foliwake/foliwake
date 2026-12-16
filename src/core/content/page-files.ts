// How an answer names a page's file: never a path that climbs out of the site's
// code, which would show the names of the folders around it.
import path from 'node:path';

import type { Scrub } from '../scrub.js';

// `../x`, `..\x`, also after `a/`: every relative path in free text that goes up.
const CLIMBING = /(?<![\w.~-])(?:[\w.-]+[\\/])*\.\.[\\/][^\s"'`()<>,;]*/g;
const HIDDEN_PATH = '<path>';

const isInside = (relative: string): boolean => relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
const posix = (relative: string): string => relative.split(path.sep).join('/') || '.';

interface PageFileRules {
  cwd: string;
  contentRoot: string;
  scrub: Scrub;
  /** For `text`, which is a message; by default `scrub`. */
  scrubMessage?: Scrub;
}

/**
 * `cwd`: what the engine's file paths are relative to. A file inside it keeps its path
 * (`content/notes.md`), one in the content root outside it is named from there
 * (`notes.md`), and any other climbing path is hidden.
 */
export function pageFileNames({ cwd, contentRoot, scrub, scrubMessage = scrub }: PageFileRules): {
  file: Scrub;
  text: Scrub;
} {
  const name = (relative: string): string => {
    const absolute = path.resolve(cwd, relative.replaceAll('\\', '/')); // a Windows path goes up on any platform
    const fromCwd = path.relative(cwd, absolute);
    if (isInside(fromCwd)) return posix(fromCwd);
    const fromContent = path.relative(contentRoot, absolute);
    return isInside(fromContent) ? posix(fromContent) : HIDDEN_PATH;
  };
  return {
    file: (file) => {
      const scrubbed = scrub(file);
      return scrubbed.includes('..') ? name(scrubbed) : scrubbed;
    },
    text: (text) => scrubMessage(text).replace(CLIMBING, name),
  };
}

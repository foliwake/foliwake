// The scrubber of messages: what went wrong, why, and how to repair it. An error of the file system in a message is
// told by its code first, before the rules of `scrub`. A field that holds content (a title, a name, a revision, a file)
// goes through `scrub` alone (scrub.ts): it may read like such an error and is none.
import { toldMessage } from '../observability/hidden-errors.js';
import type { Scrub } from './scrub.js';

export const messageScrub =
  (scrub: Scrub): Scrub =>
  (text) =>
    toldMessage(text, scrub);

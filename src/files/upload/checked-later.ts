// Which files a client knows to be checked by the server only after they are stored (files-api.md "Indexed files over 64
// MiB"), so that the time of that check begins with the completion. For every client, the browser too: nothing here may
// import from Node. A test holds the list against the registry of formats (kinds.ts).
import { WHOLE_VALIDATION_MAX } from '../limits.js';
import type { DeclaredUpload } from './batch-answers.js';

/** The formats of data files that are checked whole, in pieces. */
export const CHECKED_IN_PIECES: ReadonlySet<string> = new Set(['fwix', 'mp4']);

/** Whether the server checks the file apart from the upload; `over`: the size above which it does (tests lower it). */
export const isCheckedLater = ({ ext, bytes }: DeclaredUpload, over: number = WHOLE_VALIDATION_MAX): boolean =>
  CHECKED_IN_PIECES.has(ext.toLowerCase()) && bytes > over;

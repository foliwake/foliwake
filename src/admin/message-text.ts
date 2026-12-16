// A message as the dashboard shows it: an error, its reason, or a problem of a page with its hint. Of a file system
// error only the code and the call are shown, and no file, not even one of the site: where a name in it ends cannot be
// told. The log of the admin server has its words. A title or an ID is no message: withoutPaths alone.
import { toldMessage } from '../observability/hidden-errors.js';
import { withoutPaths } from '../shared/without-paths.js';
import type { Site } from '../sites/config.js';

type Places = Pick<Site, 'codeRoot' | 'stateDir'> | null;

/** `about`: the work the message belongs to, for the log only. */
export function messageText(text: string, site?: Places, about?: string): string {
  return toldMessage(text, (one) => withoutPaths(one, site), about);
}

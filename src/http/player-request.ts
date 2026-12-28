// A recording played on the dashboard (docs/contracts/media-catalog.md §12). An `<audio>` element sends the session's
// cookie and no header of ours, so it cannot carry the CSRF header. In its place stands what the browser itself says of
// the request and no page can change or add: it comes from a page of this very origin, and for an audio element.
import type { IncomingMessage } from 'node:http';

/** Sent by the dashboard itself, with the CSRF header: what would a player get, and why not. */
const PLAYER_HEADER = 'x-foliwake-player';

/** What of a request says who asks. */
type Asking = Pick<IncomingMessage, 'method' | 'headers'>;

/**
 * Whether an audio element of a page of this origin asks. Another host of the same domain is `same-site`, and a browser
 * that says nothing is not believed.
 */
export function isAskedByPlayer({ method, headers }: Asking): boolean {
  const isOwnPage = headers['sec-fetch-site'] === 'same-origin' && headers.origin === undefined;
  return method === 'GET' && isOwnPage && headers['sec-fetch-dest'] === 'audio';
}

/** Whether a session's request is answered as that of a player: from an element, or asked in its place. */
export const isForPlayer = (req: Asking): boolean => isAskedByPlayer(req) || req.headers[PLAYER_HEADER] === '1';

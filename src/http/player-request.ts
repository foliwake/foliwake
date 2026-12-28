// A recording or a video played on the dashboard (docs/contracts/media-catalog.md §12). An `<audio>` or `<video>`
// element sends the session's cookie and no header of ours, so it cannot carry the CSRF header. In its place stands
// what the browser itself says of the request and no page can change or add: it comes from a page of this very origin,
// and for which element.
import type { IncomingMessage } from 'node:http';

/** Sent by the dashboard itself, with the CSRF header: what would a player get, and why not. */
const PLAYER_HEADER = 'x-foliwake-player';

/** What of a request says who asks. */
type Asking = Pick<IncomingMessage, 'method' | 'headers'>;

/** An element that plays: each gets files of the media type of its own name only. */
export type PlayerElement = 'audio' | 'video';

const ELEMENTS: ReadonlySet<unknown> = new Set<PlayerElement>(['audio', 'video']);

/**
 * The element of a page of this origin that asks; null when none does. Another host of the same domain is `same-site`,
 * and a browser that says nothing is not believed.
 */
export function playerElementOf({ method, headers }: Asking): PlayerElement | null {
  const isOwnPage = headers['sec-fetch-site'] === 'same-origin' && headers.origin === undefined;
  const asks = headers['sec-fetch-dest'];
  return method === 'GET' && isOwnPage && ELEMENTS.has(asks) ? (asks as PlayerElement) : null;
}

/** Whether a session's request is answered as that of a player: from an element, or asked in its place. */
export const isForPlayer = (req: Asking): boolean =>
  playerElementOf(req) !== null || req.headers[PLAYER_HEADER] === '1';

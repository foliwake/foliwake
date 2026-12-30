// The reads of the open site, in order: only the answer to the latest one counts, also when it is a failure. An older one
// may come later, tell of older settings or of another site, and take the screen away with what is typed on it.
export type IsLatest = () => boolean;

/**
 * Starts a read of a site; the answer tells later whether it still counts. Null: another site is open, so nothing is to
 * be read. What a screen started before the switch may ask for its own site then, and must not outdate the open one.
 */
export type StartRead = (siteId: string | null) => IsLatest | null;

/** `openSite`: the site that is open now. */
export function siteReads(openSite: () => string | null): StartRead {
  let started = 0;
  return (siteId) => {
    if (siteId !== openSite()) return null;
    started += 1;
    const mine = started;
    return () => mine === started && siteId === openSite();
  };
}

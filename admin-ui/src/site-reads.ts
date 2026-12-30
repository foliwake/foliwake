// The reads of the open site, in order: only the answer to the latest one counts, also when it is a failure. An older one
// may come later, tell of older settings or of another site, and take the screen away with what is typed on it.
export type IsLatest = () => boolean;

/** Starts a read; the answer tells later whether another one was started since. */
export type StartRead = () => IsLatest;

export function siteReads(): StartRead {
  let started = 0;
  return () => {
    started += 1;
    const mine = started;
    return () => mine === started;
  };
}

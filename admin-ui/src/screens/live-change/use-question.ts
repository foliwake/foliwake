// A question about live, kept with the request it was opened with: what somebody confirms is what they read, however
// often the screen behind it is read again. When somebody else changes live meanwhile, the question closes and the
// screen says so; the server refuses such a request too.
import { useCallback, useEffect, useState } from 'react';

interface Asked<T> {
  request: T;
  /** What the screen showed when it was opened. */
  seen: string | null;
}

/**
 * `now`: what the question depends on, as the screen shows it: the live release, say. Null: not known, and that closes
 * nothing. `aboutOf`: the same as the request names it.
 */
export function useQuestion<T>(now: string | null, aboutOf: (request: T) => string) {
  const [asked, setAsked] = useState<Asked<T> | null>(null);
  const [isClosed, setIsClosed] = useState(false);
  // After a change made here the request may name a live version that the screen has not read yet.
  const isKnown = asked === null || now === null || now === asked.seen || now === aboutOf(asked.request);
  useEffect(() => {
    if (isKnown) return;
    setAsked(null);
    setIsClosed(true);
  }, [isKnown]);
  const ask = useCallback(
    (request: T) => {
      setIsClosed(false);
      setAsked({ request, seen: now });
    },
    [now],
  );
  const close = useCallback(() => setAsked(null), []);
  return { request: isKnown ? (asked?.request ?? null) : null, isClosed, ask, close };
}

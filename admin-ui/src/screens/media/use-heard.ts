// What a screen reader is told of an upload: every file whose state changed, once.
import { useEffect, useRef, useState } from 'react';

/** `now`: what is to be said of each file, by its key. The last changes, as one text. */
export function useHeard(now: ReadonlyMap<number, string>): string {
  const before = useRef<ReadonlyMap<number, string>>(new Map());
  const [heard, setHeard] = useState('');
  const all = [...now].map(([key, text]) => `${key} ${text}`).join('\n');
  useEffect(() => {
    const changed = [...now].filter(([key, text]) => before.current.get(key) !== text).map(([, text]) => text);
    before.current = now;
    if (changed.length > 0) setHeard(changed.join(' '));
  }, [all]); // eslint-disable-line react-hooks/exhaustive-deps
  return heard;
}

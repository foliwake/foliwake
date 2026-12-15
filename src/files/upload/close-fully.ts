// A file stream's descriptor closed for sure. A stream settles (a pipeline rejects, a web stream's cancel resolves)
// before its descriptor is closed: until then the file takes disk even when unlinked, so the spool path (spool.ts)
// lets a charge or a pin go only after this answers.
import type { Stream } from 'node:stream';

/** A stream that emits 'close' once its descriptor is closed (every `fs` stream does). */
type Closing = Stream & { closed: boolean; destroy(): unknown };

/** Destroys the stream unless it closed already, and answers once its descriptor is closed. */
export function closeFully(stream: Closing): Promise<void> {
  if (stream.closed) return Promise.resolve();
  const closed = new Promise<void>((resolve) => stream.once('close', () => resolve()));
  stream.destroy();
  return closed;
}

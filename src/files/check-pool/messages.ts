// What the engine and a check thread say to each other (thread.ts, worker.ts). The thread holds no file and no store:
// it asks for one window of bytes at a time and gets it in a buffer that is transferred, not copied.
import type { FileCheck } from '../kinds.js';

/** To the thread: check a file of `size` bytes as the format `ext`, or the window it asked for. */
export type ToThread =
  { type: 'check'; ext: string; label: string; size: number } | { type: 'bytes'; bytes: Uint8Array<ArrayBuffer> };

/** From the thread: it needs a window, has a verdict, or its check ended with an error that is no verdict. */
export type FromThread =
  | { type: 'read'; offset: number; length: number }
  | { type: 'verdict'; checked: FileCheck }
  | { type: 'failed'; message: string };

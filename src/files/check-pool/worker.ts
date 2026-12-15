// The check thread: it runs the whole check of one file at a time and reads the file through the engine (thread.ts). A
// check may keep this thread busy for seconds in one call; the engine ends the thread when a check takes too long.
import { parentPort } from 'node:worker_threads';

import { windowedSource } from '../byte-source.js';
import { formatOf, kindForAny } from '../kinds.js';
import type { FromThread, ToThread } from './messages.js';

if (parentPort === null) throw new Error('the check worker runs only as a thread of the engine');
const engine = parentPort;

/** Takes the window the check waits for. */
let deliver: ((bytes: Uint8Array) => void) | null = null;

const say = (message: FromThread): void => engine.postMessage(message);

function readWindow(offset: number, length: number): Promise<Uint8Array> {
  return new Promise((resolve) => {
    deliver = resolve;
    say({ type: 'read', offset, length });
  });
}

async function check({ ext, label, size }: Extract<ToThread, { type: 'check' }>): Promise<void> {
  const kind = kindForAny(ext);
  const format = kind && formatOf(kind, ext);
  if (!format?.checkWhole) throw new Error(`${ext} has no check of the whole file`);
  say({ type: 'verdict', checked: await format.checkWhole(windowedSource(size, readWindow), label) });
}

engine.on('message', (message: ToThread) => {
  if (message.type === 'bytes') return deliver?.(message.bytes);
  check(message).catch((error: unknown) => {
    say({ type: 'failed', message: error instanceof Error ? error.message : String(error) });
  });
});

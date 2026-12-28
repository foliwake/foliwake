// The time of an upload step that holds something others wait for: the memory for a picture, the turn of a session's
// completions, room on the disk, pinned parts. The store or a check it waits for may never answer. So the whole step
// has a time by the size of its file, and gives back what it holds when that is over, whatever has not settled by then.
//
// A client that leaves does not end the step: a file that is on its way to the store is stored, and the next request
// finds it. It ends only what is done for the client alone (`run.signal`): a check, and the wait for a place.
//
// What was given up may still settle later. So a step asks `ends` before it begins anything new.
import { unlessAborted } from '../../shared/idle-watch.js';
import { CheckLimit } from '../check-pool/limit.js';
import { largeCheckDeadlineMs } from '../limits.js';
import type { UploadContext } from './context.js';
import type { DeclaredFile } from './declared.js';

/** Runs `step` in its time. It gets a context whose checks and waits end then too, and `ends`, aborted at that time. */
export async function inStepTime<T>(
  context: UploadContext,
  file: DeclaredFile,
  step: (context: UploadContext, ends: AbortSignal) => Promise<T>,
): Promise<T> {
  const { run } = context;
  const limit = new CheckLimit(run?.deadlineMs ?? largeCheckDeadlineMs(file.bytes));
  const ends = limit.signal;
  const signal = run?.signal ? AbortSignal.any([run.signal, ends]) : ends;
  try {
    return await unlessAborted(step({ ...context, run: { ...run, signal } }, ends), ends);
  } finally {
    limit.release();
  }
}

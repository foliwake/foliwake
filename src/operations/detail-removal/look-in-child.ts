// Does one task at a site in a process of its own. Each of them reads every operation of the site, which takes seconds
// for a large history, and SQLite reads in one go: in the server's process, every page and request would wait for it.
// (A thread would not do: the state lease belongs to a process.)
import { type ChildProcess, fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import type { Decision, DecisionResult, ShownSite } from './decide.js';
import type { Look } from './look-after.js';

const CHILD = fileURLToPath(new URL('./look-child.js', import.meta.url));
/** A batch takes a part of a second; a process that is still there after this hangs. */
const STOP_WITHIN_MS = 10_000;

export type Task = { kind: 'look' } | { kind: 'show' } | { kind: 'decide'; decision: Decision };

export interface Answers {
  look: Look;
  show: ShownSite;
  decide: DecisionResult;
}

export interface ChildRequest<T extends Task = Task> {
  configFile: string;
  site: string;
  task: T;
}

/** `answer` null: the configuration has no such site any more. */
export type ChildMessage = { approved: true } | { answer: Answers[Task['kind']] | null } | { problem: string };

/** Resolves when the process has ended, with its last message; null: it ended without one. */
async function lastMessageOf(child: ChildProcess, onApproved: () => void): Promise<ChildMessage | null> {
  let last: ChildMessage | null = null;
  child.on('message', (message) => {
    last = message as ChildMessage;
    if ('approved' in last) onApproved();
  });
  await once(child, 'close');
  return last;
}

/** Asks the process to end; one that does not is killed: an unfinished batch is undone by SQLite. */
function askToEnd(child: ChildProcess): NodeJS.Timeout {
  child.kill('SIGTERM');
  return setTimeout(() => child.kill('SIGKILL'), STOP_WITHIN_MS);
}

/** The answer; null: there is no such site any more, or `signal` ended the task. Throws when the process fails. */
export async function doInChild<T extends Task>(
  request: ChildRequest<T>,
  signal: AbortSignal,
  onApproved: () => void = () => {},
): Promise<Answers[T['kind']] | null> {
  if (signal.aborted) return null;
  const child = fork(CHILD, [], { execArgv: ['--no-warnings'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  let killing: NodeJS.Timeout | undefined;
  const onStop = (): void => {
    killing = askToEnd(child);
  };
  signal.addEventListener('abort', onStop, { once: true });
  try {
    const ending = lastMessageOf(child, onApproved);
    child.send(request, () => {}); // a process that is gone by now says so with its end
    const last = await ending;
    if (signal.aborted) return null;
    if (last !== null && 'problem' in last) throw new Error(last.problem);
    if (last === null || !('answer' in last)) throw new Error('its process ended without an answer');
    return last.answer as Answers[T['kind']] | null; // the child answers the task that it was given
  } finally {
    signal.removeEventListener('abort', onStop);
    clearTimeout(killing);
  }
}

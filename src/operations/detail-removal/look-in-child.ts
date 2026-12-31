// Does one look at a site in a process of its own. A look reads every operation of the site, which takes seconds for a
// large history, and SQLite reads in one go: in the server's process, every page and request would wait for it. (A
// thread would not do: the state lease belongs to a process.)
import { type ChildProcess, fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import type { Look } from './look-after.js';

const CHILD = fileURLToPath(new URL('./look-child.js', import.meta.url));
/** A batch takes a part of a second; a process that is still there after this hangs. */
const STOP_WITHIN_MS = 10_000;

export interface ChildRequest {
  configFile: string;
  site: string;
}

/** `look` null: the configuration has no such site any more. */
export type ChildAnswer = { look: Look | null } | { problem: string };

/** Resolves when the process has ended, with its answer; null: it ended without one. */
async function answerOf(child: ChildProcess): Promise<ChildAnswer | null> {
  let answer: ChildAnswer | null = null;
  child.once('message', (message) => {
    answer = message as ChildAnswer;
  });
  await once(child, 'close');
  return answer;
}

/** Asks the process to end; one that does not is killed: an unfinished batch is undone by SQLite. */
function askToEnd(child: ChildProcess): NodeJS.Timeout {
  child.kill('SIGTERM');
  return setTimeout(() => child.kill('SIGKILL'), STOP_WITHIN_MS);
}

/** The look; null: there is no such site any more, or `signal` ended it. Throws when the process fails. */
export async function lookInChild(request: ChildRequest, signal: AbortSignal): Promise<Look | null> {
  if (signal.aborted) return null;
  const child = fork(CHILD, [], { execArgv: ['--no-warnings'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  let killing: NodeJS.Timeout | undefined;
  const onStop = (): void => {
    killing = askToEnd(child);
  };
  signal.addEventListener('abort', onStop, { once: true });
  try {
    const ending = answerOf(child);
    child.send(request, () => {}); // a process that is gone by now says so with its end
    const answer = await ending;
    if (signal.aborted) return null;
    if (answer === null) throw new Error('its process ended without an answer');
    if ('problem' in answer) throw new Error(answer.problem);
    return answer.look;
  } finally {
    signal.removeEventListener('abort', onStop);
    clearTimeout(killing);
  }
}

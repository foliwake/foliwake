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

/** It reads the configuration and local databases: none of the server's secrets, and none of its options for Node. */
function childEnvironment(): NodeJS.ProcessEnv {
  const { PATH, TMPDIR } = process.env;
  return { ...(PATH === undefined ? {} : { PATH }), ...(TMPDIR === undefined ? {} : { TMPDIR }) };
}

/**
 * The look, also one that `signal` ended after some batches. Null: there is no such site any more, or `signal` ended
 * it before it could say anything. Throws when the process fails.
 */
export async function lookInChild(request: ChildRequest, signal: AbortSignal): Promise<Look | null> {
  if (signal.aborted) return null;
  const child = fork(CHILD, [], {
    env: childEnvironment(),
    execArgv: ['--no-warnings'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  let killing: NodeJS.Timeout | undefined;
  const onStop = (): void => {
    killing = askToEnd(child);
  };
  signal.addEventListener('abort', onStop, { once: true });
  try {
    const ending = answerOf(child);
    child.send(request, () => {}); // a process that is gone by now says so with its end
    const answer = await ending;
    if (answer !== null && 'look' in answer) return answer.look;
    if (signal.aborted) return null;
    throw new Error(answer === null ? 'its process ended without an answer' : answer.problem);
  } finally {
    signal.removeEventListener('abort', onStop);
    clearTimeout(killing);
  }
}

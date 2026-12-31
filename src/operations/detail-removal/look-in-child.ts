// Does one task at a site in a process of its own. Each of them reads every operation of the site, which takes seconds
// for a large history, and SQLite reads in one go: in the server's process, every page and request would wait for it.
// (A thread would not do: the state lease belongs to a process.)
import { type ChildProcess, fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import type { Decision, DecisionResult, ShownSite } from './decide.js';
import type { Look } from './look-after.js';
import type { Blocker } from './rule.js';

const CHILD = fileURLToPath(new URL('./look-child.js', import.meta.url));
/** A batch takes a part of a second; a process that is still there after this hangs. */
const STOP_WITHIN_MS = 10_000;

export type Task = { kind: 'look' } | { kind: 'show' } | { kind: 'decide'; decision: Decision };

export interface Answers {
  look: Look;
  show: ShownSite | { obstacle: Blocker };
  decide: DecisionResult;
}

export interface ChildRequest<T extends Task = Task> {
  configFile: string;
  site: string;
  task: T;
}

/**
 * `asks`: the account may have lost its right since the server looked, so the server says it again (ParentMessage).
 * `answer` null: the configuration has no such site any more.
 */
export type ChildMessage =
  { asks: 'may-approve' } | { approved: true } | { answer: Answers[Task['kind']] | null } | { problem: string };

/** The answer of the server to `asks`. */
export interface ParentMessage {
  mayApprove: boolean;
}

/** What the process of a decision needs from the server while it works. */
export interface DecisionParent {
  /** Whether the account may still decide; one that fails is a no. */
  mayApprove: () => Promise<boolean>;
  /** The approval is written. */
  onApproved: () => void;
}

/** Of a task that approves nothing. */
const NO_DECISION: DecisionParent = { mayApprove: async () => false, onApproved: () => {} };

async function answerWhether(child: ChildProcess, { mayApprove }: DecisionParent): Promise<void> {
  const answer: ParentMessage = { mayApprove: await mayApprove().catch(() => false) };
  if (child.connected) child.send(answer, () => {}); // a process that is gone by now says so with its end
}

/** Resolves when the process has ended, with its last message; null: it ended without one. */
async function lastMessageOf(child: ChildProcess, parent: DecisionParent): Promise<ChildMessage | null> {
  let last: ChildMessage | null = null;
  child.on('message', (received) => {
    const message = received as ChildMessage;
    if ('asks' in message) void answerWhether(child, parent);
    else if ('approved' in message) parent.onApproved();
    else last = message;
  });
  await once(child, 'close');
  return last;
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
 * The answer, also of a task that `signal` ended after some batches. Null: there is no such site any more, or `signal`
 * ended it before it could say anything. Throws when the process fails.
 */
export async function doInChild<T extends Task>(
  request: ChildRequest<T>,
  signal: AbortSignal,
  parent: DecisionParent = NO_DECISION,
): Promise<Answers[T['kind']] | null> {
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
    const ending = lastMessageOf(child, parent);
    child.send(request, () => {}); // a process that is gone by now says so with its end
    const last = await ending;
    // The child answers the task that it was given.
    if (last !== null && 'answer' in last) return last.answer as Answers[T['kind']] | null;
    if (signal.aborted) return null;
    throw new Error(last !== null && 'problem' in last ? last.problem : 'its process ended without an answer');
  } finally {
    signal.removeEventListener('abort', onStop);
    clearTimeout(killing);
  }
}

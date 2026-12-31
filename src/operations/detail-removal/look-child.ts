// The process of one task at a site (look-in-child.ts starts it): a look of the server, the numbers for the owner, or
// what the owner chose. It reads the configuration itself, sends the answer to the server and ends. When the server
// asks it to, or is gone, it ends after the batch that is being done.
import { once } from 'node:events';

import type { Site } from '../../sites/config.js';
import { readProjectReadOnly } from '../../sites/read-only-project.js';
import { type Decision, decideAbout, showSite } from './decide.js';
import type { Answers, ChildMessage, ChildRequest, ParentMessage, Task } from './look-in-child.js';
import { lookAfterSite } from './look-after.js';

/** The server only has to read the account: one that says nothing for so long is no yes. */
const ANSWER_WITHIN_MS = 10_000;

const stopping = new AbortController();
const { signal } = stopping;
const stop = (): void => stopping.abort();
process.on('disconnect', stop).on('SIGTERM', stop).on('SIGINT', stop);

function send(message: ChildMessage, done: () => void = () => {}): void {
  if (process.connected) process.send?.(message, done);
}

/** Asks the server whether the account may still decide; false also when no answer comes. */
async function mayApprove(): Promise<boolean> {
  const end = AbortSignal.any([signal, AbortSignal.timeout(ANSWER_WITHIN_MS)]);
  try {
    const answer = once(process, 'message', { signal: end });
    send({ asks: 'may-approve' });
    const [message] = (await answer) as [ParentMessage];
    return message.mayApprove === true;
  } catch {
    return false;
  }
}

const decideHere = (site: Site, decision: Decision) =>
  decideAbout({ site, decision, signal, mayApprove, onApproved: () => send({ approved: true }) });

function doTask(site: Site, task: Task): Promise<Answers[Task['kind']]> {
  switch (task.kind) {
    case 'look':
      return lookAfterSite({ site, signal });
    case 'show':
      return showSite(site);
    case 'decide':
      return decideHere(site, task.decision);
  }
}

async function answerTo({ configFile, site: id, task }: ChildRequest): Promise<ChildMessage> {
  try {
    const { sites } = await readProjectReadOnly(configFile);
    const site = sites.get(id);
    return { answer: site === undefined ? null : await doTask(site, task) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

function sendLast(message: ChildMessage): void {
  send(message, () => {
    if (process.connected) process.disconnect();
  });
}

process.once('message', (request) => void answerTo(request as ChildRequest).then(sendLast));

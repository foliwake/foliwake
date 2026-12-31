// The process of one task at a site (look-in-child.ts starts it): a look of the server, the numbers for the owner, or
// what the owner chose. It reads the configuration itself, sends the answer to the server and ends. When the server
// asks it to, or is gone, it ends after the batch that is being done.
import type { Site } from '../../sites/config.js';
import { readProjectReadOnly } from '../../sites/read-only-project.js';
import { decideAbout, showSite } from './decide.js';
import type { Answers, ChildMessage, ChildRequest, Task } from './look-in-child.js';
import { lookAfterSite } from './look-after.js';

const stopping = new AbortController();
const { signal } = stopping;
const stop = (): void => stopping.abort();
process.on('disconnect', stop).on('SIGTERM', stop).on('SIGINT', stop);

function send(message: ChildMessage, done: () => void = () => {}): void {
  if (process.connected) process.send?.(message, done);
}

function doTask(site: Site, task: Task): Promise<Answers[Task['kind']]> {
  switch (task.kind) {
    case 'look':
      return lookAfterSite({ site, signal });
    case 'show':
      return showSite(site);
    case 'decide':
      return decideAbout({ site, decision: task.decision, signal, onApproved: () => send({ approved: true }) });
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

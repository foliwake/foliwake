// The process of one look at a site (look-in-child.ts starts it). It reads the configuration itself, sends the look to
// the server and ends. When the server asks it to, or is gone, it ends after the batch that is being done.
import { readProjectReadOnly } from '../../sites/read-only-project.js';
import type { ChildAnswer, ChildRequest } from './look-in-child.js';
import { type Look, lookAfterSite } from './look-after.js';

const stopping = new AbortController();
const stop = (): void => stopping.abort();
process.on('disconnect', stop).on('SIGTERM', stop).on('SIGINT', stop);

async function look({ configFile, site: id }: ChildRequest): Promise<Look | null> {
  const { sites } = await readProjectReadOnly(configFile);
  const site = sites.get(id);
  return site === undefined ? null : lookAfterSite({ site, signal: stopping.signal });
}

async function answerTo(request: ChildRequest): Promise<ChildAnswer> {
  try {
    return { look: await look(request) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

function send(answer: ChildAnswer): void {
  if (!process.connected) return;
  process.send?.(answer, () => {
    if (process.connected) process.disconnect();
  });
}

process.once('message', (request) => void answerTo(request as ChildRequest).then(send));

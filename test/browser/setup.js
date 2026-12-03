// Shared per-file setup: one test server and one browser per test file.
import { before, after, afterEach } from 'node:test';
import { launchBrowser, openPage } from '../helpers/browser.js';
import { startServer } from './harness.js';

export function useBrowser() {
  const ctx = { server: null, browser: null, contexts: [] };
  before(async () => {
    ctx.server = await startServer();
    ctx.browser = await launchBrowser();
  });
  afterEach(async () => {
    await Promise.all(ctx.contexts.splice(0).map((c) => c.close()));
    ctx.server.reset();
  });
  after(async () => {
    await ctx.browser?.close();
    await ctx.server?.close();
  });
  ctx.open = async (options) => {
    const opened = await openPage(ctx.browser, options);
    ctx.contexts.push(opened.context);
    return opened;
  };
  return ctx;
}

// accordion.js stub that delegates to the real module (served at ?real) and
// counts init calls in window.__initCalls; `throwFirst` makes call 1 throw.
export async function stubAccordion(server, { throwFirst = false } = {}) {
  const { readFile } = await import('node:fs/promises');
  const real = await readFile(new URL('../../components/accordion/accordion.js', import.meta.url), 'utf8');
  server.override('/components/accordion/accordion.js?real', { body: real });
  server.override('/components/accordion/accordion.js', {
    body: `import real from './accordion.js?real';
let calls = 0;
export default function init(root) {
  calls += 1;
  window.__initCalls = calls;
  ${throwFirst ? "if (calls === 1) throw new Error('boom on first root');" : ''}
  return real(root);
}`,
  });
}

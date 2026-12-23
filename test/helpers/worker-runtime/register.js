// Runs the delivery Worker's real entry point (packages/worker-origin/src/index.js) in Node for tests. Its modules are
// loaded from their own source text, unchanged but for where their imports point: the two `cloudflare:` modules to the
// stand-ins beside this file, the Worker's own files to the same treatment, and package names to the modules the
// engine resolves. No loader hook is installed. The Web APIs the runtime adds (`caches`, `FixedLengthStream`) are set
// up here. Set the Worker's environment with `setWorkerEnv`, then `loadWorker()`: it reads its environment as it
// loads, as on Cloudflare.
import { readFile } from 'node:fs/promises';

import { installCaches, installFixedLengthStream } from './web-apis.js';

const WORKER_SRC = new URL('../../../packages/worker-origin/src/', import.meta.url);

const STAND_INS = {
  'cloudflare:node': new URL('./cloudflare-node.js', import.meta.url).href,
  'cloudflare:workers': new URL('./cloudflare-workers.js', import.meta.url).href,
};

installCaches();
installFixedLengthStream();

/** The Worker's bindings and variables (wrangler.delivery.example.jsonc), read by `cloudflare:workers`'s `env`. */
export function setWorkerEnv(env) {
  globalThis.__foliwakeWorkerEnv = env;
}

const loaded = new Map();

// Where one import of a Worker file points here: a stand-in, another Worker file as loaded here, or a package.
async function targetOf(specifier, from) {
  if (STAND_INS[specifier]) return STAND_INS[specifier];
  if (specifier.startsWith('.')) return moduleUrlOf(new URL(specifier, from));
  return import.meta.resolve(specifier);
}

/** A Worker file as a module whose imports point as `targetOf` says. */
async function moduleUrlOf(file) {
  if (!loaded.has(file.href)) loaded.set(file.href, rewritten(file));
  return loaded.get(file.href);
}

async function rewritten(file) {
  let source = await readFile(file, 'utf8');
  const specifiers = [...new Set([...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]))];
  for (const specifier of specifiers) {
    source = source.replaceAll(`from '${specifier}'`, `from '${await targetOf(specifier, file)}'`);
  }
  return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
}

/** The delivery Worker's default export, loaded once. */
export async function loadWorker() {
  return (await import(await moduleUrlOf(new URL('index.js', WORKER_SRC)))).default;
}

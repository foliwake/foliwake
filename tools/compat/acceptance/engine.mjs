// The engine modules the acceptance harness compiles with, loaded from one engine build (its dist/).
// Each engine runs in its own process (collect.mjs), so two builds never share a module instance.
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Modules of dist/ the harness uses, by the name it uses them under. */
const MODULES = {
  content: 'content/index.js',
  siteCode: 'content/site-code.js',
  references: 'content/reference-resolve.js',
  descriptorCheck: 'content/descriptor-check.js',
  diagnostics: 'content/diagnostics.js',
  examples: 'blocks/render.js',
  config: 'sites/config.js',
  siteContent: 'operations/site-content.js',
  code: 'publish/code.js',
  git: 'publish/git.js',
  media: 'media/index.js',
  sizeLimits: 'files/size-limits.js',
  records: 'publish/records.js',
};

/** The kit every code release carries; readFields comes from it. */
const KIT_FILE = 'site-kit/block-kit.js';

async function importFrom(root, relative) {
  const file = path.join(root, 'dist', relative);
  await access(file).catch(() => {
    throw new Error(`${file} is missing: build the engine at ${root} first (node tools/build.mjs)`);
  });
  return import(pathToFileURL(file).href);
}

/** The engine at `root`: its modules and the bytes of its block kit. */
export async function loadEngine(root) {
  const engine = { root };
  for (const [name, relative] of Object.entries(MODULES)) engine[name] = await importFrom(root, relative);
  engine.kitSource = await readFile(path.join(root, KIT_FILE), 'utf8');
  return engine;
}

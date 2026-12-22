// One engine's side of the acceptance harness, run in its own process by tools/compat/acceptance.mjs:
//   node tools/compat/acceptance/collect.mjs <engine-root> <sites.json> <work-dir> <ws-endpoint> <out.json>
// Compiles every listed site with the engine built at <engine-root> and writes what the harness compares.
// <sites.json> is the resolved site list ({ "sites": [...] }, manifest.mjs). <work-dir> is an empty folder the
// caller owns and removes (site state, image caches), so a collector stopped early leaves nothing behind.
// <ws-endpoint> is the browser the caller started and closes (fields.mjs withBrowserServer).
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadEngine } from './engine.mjs';
import { htmlEntries, openFieldReader } from './fields.mjs';
import { compileSite } from './site.mjs';

async function compileAll(engine, sites, workDir) {
  const compiled = {};
  for (const [index, spec] of sites.entries()) {
    try {
      compiled[spec.name] = await compileSite(engine, spec, path.join(workDir, String(index)));
    } catch (error) {
      throw new Error(`site ${spec.name}: ${error?.stack ?? error}`);
    }
  }
  return compiled;
}

async function addFields(engine, compiled, wsEndpoint) {
  const reader = await openFieldReader(engine.kitSource, wsEndpoint);
  try {
    for (const site of Object.values(compiled)) Object.assign(site, await reader.read(htmlEntries(site)));
  } finally {
    await reader.close();
  }
}

/** The snapshot of one engine over `sites`, working in `workDir` and reading fields in the browser at `wsEndpoint`. */
export async function collect(engineRoot, sites, workDir, wsEndpoint) {
  const engine = await loadEngine(engineRoot);
  const compiled = await compileAll(engine, sites, workDir);
  await addFields(engine, compiled, wsEndpoint);
  const { HTML_CONTRACT: htmlContract } = engine.content;
  return { engine: { root: engineRoot, htmlContract, kitDigest: engine.kitDigest }, sites: compiled };
}

async function main([engineRoot, sitesFile, workDir, wsEndpoint, out]) {
  if (!engineRoot || !sitesFile || !workDir || !wsEndpoint || !out) {
    console.error(
      'usage: node tools/compat/acceptance/collect.mjs <engine-root> <sites.json> <work-dir> <ws-endpoint> <out.json>',
    );
    process.exit(2);
  }
  const { sites } = JSON.parse(await readFile(sitesFile, 'utf8'));
  const snapshot = await collect(path.resolve(engineRoot), sites, path.resolve(workDir), wsEndpoint);
  await writeFile(out, JSON.stringify(snapshot));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));

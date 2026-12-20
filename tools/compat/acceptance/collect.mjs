// One engine's side of the acceptance harness, run in its own process by tools/compat/acceptance.mjs:
//   node tools/compat/acceptance/collect.mjs <engine-root> <sites.json> <out.json>
// Compiles every listed site with the engine built at <engine-root> and writes what the harness compares.
// <sites.json> is the resolved site list ({ "sites": [...] }, manifest.mjs).
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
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

async function addFields(engine, compiled) {
  const reader = await openFieldReader(engine.kitSource);
  try {
    for (const site of Object.values(compiled)) Object.assign(site, await reader.read(htmlEntries(site)));
  } finally {
    await reader.close();
  }
}

/** The snapshot of one engine over `sites`. */
export async function collect(engineRoot, sites) {
  const engine = await loadEngine(engineRoot);
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-'));
  try {
    const compiled = await compileAll(engine, sites, workDir);
    await addFields(engine, compiled);
    return { engine: { root: engineRoot, htmlContract: engine.content.HTML_CONTRACT }, sites: compiled };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function main([engineRoot, sitesFile, out]) {
  if (!engineRoot || !sitesFile || !out) {
    console.error('usage: node tools/compat/acceptance/collect.mjs <engine-root> <sites.json> <out.json>');
    process.exit(2);
  }
  const { sites } = JSON.parse(await readFile(sitesFile, 'utf8'));
  const snapshot = await collect(path.resolve(engineRoot), sites);
  await writeFile(out, JSON.stringify(snapshot));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));

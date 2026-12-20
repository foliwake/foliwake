// The sites the harness compiles: a manifest file the caller writes (local checkouts differ per computer), plus
// the engine's own content fixtures. Manifest format (paths relative to the manifest file):
//
//   {
//     "sites": [
//       { "name": "showroom", "config": "../showroom/foliwake.config.json", "site": "showroom" },
//       { "name": "sample", "root": "../sample-site" }
//     ],
//     "engineFixtures": true
//   }
//
// `config` names a project configuration (`site` picks one of its sites; optional with one site). Its sources
// must be working folders (local Markdown). `root` names a folder with its code and a `content/` folder.
// `"release": true` marks a site that must build a code release in a full run (completeness.mjs).
// `engineFixtures` (default true) adds the engine's own inputs: every folder of test/fixtures/content, the
// repository's content/, the sites of test/fixtures/acceptance and the starters of `create-foliwake`.
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STARTERS_ROOT } from 'create-foliwake/starters';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CONTENT_FIXTURES = path.join(REPO, 'test/fixtures/content');
/** Sites made for the harness: each covers block HTML the others may not have (a project configuration each). */
const ACCEPTANCE_FIXTURES = path.join(REPO, 'test/fixtures/acceptance');
const CONFIG_FILE = 'foliwake.config.json';

async function isDirectory(file) {
  const info = await stat(file).catch(() => null);
  return info?.isDirectory() ?? false;
}

/** The folders under `dir` that have a content/ folder, as folder sites named `<prefix><folder>`. */
async function contentFolders(dir, prefix) {
  const sites = [];
  for (const name of (await readdir(dir)).sort()) {
    const root = path.join(dir, name);
    if (await isDirectory(path.join(root, 'content'))) sites.push({ name: `${prefix}${name}`, root });
  }
  return sites;
}

async function acceptanceFixtures() {
  const names = (await readdir(ACCEPTANCE_FIXTURES)).sort();
  return names.map((name) => ({
    name: `fixture/acceptance/${name}`,
    config: path.join(ACCEPTANCE_FIXTURES, name, CONFIG_FILE),
  }));
}

/** The engine's own sites (`engine: true`): content fixtures, repository content, acceptance fixtures, starters. */
export async function engineFixtures() {
  const sites = [
    ...(await contentFolders(CONTENT_FIXTURES, 'fixture/')),
    { name: 'fixture/(repository)', root: REPO },
    ...(await acceptanceFixtures()),
    ...(await contentFolders(STARTERS_ROOT, 'fixture/starter/')),
  ];
  return sites.map((site) => ({ ...site, engine: true }));
}

function siteProblem(site, index) {
  const where = `sites[${index}]`;
  if (typeof site !== 'object' || site === null) return `${where} is not an object`;
  if (typeof site.name !== 'string' || site.name === '') return `${where}: "name" must be a non-empty string`;
  if ((typeof site.config === 'string') === (typeof site.root === 'string')) {
    return `${where} (${site.name}): give exactly one of "config" and "root"`;
  }
  if (site.site !== undefined && typeof site.config !== 'string') return `${where}: "site" goes with "config"`;
  if (site.release !== undefined && typeof site.release !== 'boolean') {
    return `${where}: "release" must be true or false`;
  }
  return null;
}

function resolveSite(site, dir) {
  const release = site.release === true;
  if (typeof site.config === 'string') {
    return { name: site.name, config: path.resolve(dir, site.config), site: site.site, release };
  }
  return { name: site.name, root: path.resolve(dir, site.root), release };
}

/** The checked sites of `manifest`, its own first, then the engine fixtures unless it turns them off. */
export function sitesOf(manifest, dir, fixtures) {
  const listed = manifest.sites ?? [];
  if (!Array.isArray(listed)) throw new Error('manifest: "sites" must be a list');
  const problems = listed.map(siteProblem).filter(Boolean);
  if (problems.length > 0) throw new Error(`manifest: ${problems.join('; ')}`);
  const sites = [
    ...listed.map((site) => resolveSite(site, dir)),
    ...(manifest.engineFixtures === false ? [] : fixtures),
  ];
  const names = sites.map((site) => site.name);
  const repeated = names.filter((name, index) => names.indexOf(name) !== index);
  if (repeated.length > 0) throw new Error(`manifest: site names used twice: ${[...new Set(repeated)].join(', ')}`);
  return sites;
}

/** Reads the manifest at `file` (null: the engine fixtures alone). */
export async function readManifest(file) {
  if (file === null) return sitesOf({}, REPO, await engineFixtures());
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  return sitesOf(manifest, path.dirname(file), await engineFixtures());
}

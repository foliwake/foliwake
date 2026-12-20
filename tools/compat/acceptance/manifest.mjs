// The sites the harness compiles: a manifest file the caller writes (local checkouts differ per computer), plus
// the engine's own content fixtures. Manifest format (paths relative to the manifest file):
//
//   {
//     "sites": [
//       { "name": "my-site", "config": "../my-site/foliwake.config.json", "site": "my-site" },
//       { "name": "sample", "root": "../sample-site" }
//     ],
//     "engineFixtures": true
//   }
//
// `config` names a project configuration (`site` picks one of its sites; optional with one site). Its sources
// must be working folders (local Markdown). `root` names a folder with its code and a `content/` folder.
// `"release": true` marks a site that must build a code release in a full run (completeness.mjs).
// Two entries may not compile the same site: the same code root and content folders, in either form, links
// resolved.
// An acceptance fixture may have an `expected.json` ({ "pages": { "<source>": ["<diagnostic code>", …] } }):
// a full run checks those codes in both engines.
// `engineFixtures` (default true) adds the engine's own inputs: every folder of test/fixtures/content, the
// repository's content/, the sites of test/fixtures/acceptance and the starters of `create-foliwake`.
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STARTERS_ROOT } from 'create-foliwake/starters';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CONTENT_FIXTURES = path.join(REPO, 'test/fixtures/content');
/** Sites made for the harness: each covers block HTML the others may not have (a project configuration each). */
const ACCEPTANCE_FIXTURES = path.join(REPO, 'test/fixtures/acceptance');
const CONFIG_FILE = 'foliwake.config.json';
const EXPECTED_FILE = 'expected.json';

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

async function expectedOf(dir) {
  const text = await readFile(path.join(dir, EXPECTED_FILE), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return text === null ? undefined : JSON.parse(text).pages;
}

async function acceptanceFixtures() {
  const sites = [];
  for (const name of (await readdir(ACCEPTANCE_FIXTURES)).sort()) {
    const dir = path.join(ACCEPTANCE_FIXTURES, name);
    const site = { name: `fixture/acceptance/${name}`, config: path.join(dir, CONFIG_FILE) };
    const expected = await expectedOf(dir);
    sites.push(expected === undefined ? site : { ...site, expected });
  }
  return sites;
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
  if (site.site !== undefined && !(typeof site.site === 'string' && site.site !== '')) {
    return `${where}: "site" must be a site id`;
  }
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

/** The site of a configuration an entry names: its `site`, or the configuration's only site. */
async function configuredSiteOf(entry) {
  const raw = JSON.parse(await readFile(entry.config, 'utf8'));
  const sites = Array.isArray(raw.sites) ? raw.sites : [];
  const only = sites.length === 1 ? sites[0] : undefined;
  const site = entry.site === undefined ? only : sites.find((candidate) => candidate?.id === entry.site);
  if (site === undefined)
    throw new Error(`manifest: ${entry.name}: ${entry.config} names no site "${entry.site ?? ''}"`);
  return site;
}

/** A content source by its folder, links resolved; a source without a folder by its settings. */
async function sourceKey(dir, source) {
  const root = source?.settings?.root;
  if (typeof root !== 'string') return `source ${JSON.stringify(source)}`;
  return `folder ${await realpath(path.resolve(dir, root))}`;
}

/** What an entry compiles, in either form: its code root and its content sources, links resolved. */
async function targetOf(entry) {
  if (entry.root !== undefined) {
    const content = `folder ${await realpath(path.join(entry.root, 'content'))}`;
    return JSON.stringify([await realpath(entry.root), [content]]);
  }
  const dir = path.dirname(entry.config);
  const site = await configuredSiteOf(entry);
  const code = await realpath(path.resolve(dir, site.code?.root ?? '.'));
  const content = await Promise.all((site.sources ?? []).map((source) => sourceKey(dir, source)));
  return JSON.stringify([code, content.sort()]);
}

/** Refuses entries that compile the same site under two names. */
export async function refuseRepeatedTargets(sites) {
  const seen = new Map();
  for (const site of sites) {
    const target = await targetOf(site);
    if (seen.has(target)) throw new Error(`manifest: ${seen.get(target)} and ${site.name} are the same site`);
    seen.set(target, site.name);
  }
  return sites;
}

/** Reads the manifest at `file` (null: the engine fixtures alone). */
export async function readManifest(file) {
  if (file === null) return refuseRepeatedTargets(sitesOf({}, REPO, await engineFixtures()));
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  return refuseRepeatedTargets(sitesOf(manifest, path.dirname(file), await engineFixtures()));
}

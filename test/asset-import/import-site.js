// A site over a local folder store with a real API listener, whose pages name pictures by art key, for the tests of
// `foliwake asset import`. The import runs in this process against that listener; the server it uses can be made to
// fail at a named point, as if the command had been killed there. Not a test file: the tests import it.
import '../isolate-ledger.js';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { applyPlan } from '../../dist/asset-import/apply.js';
import { takeInventory } from '../../dist/asset-import/inventory.js';
import { makePlan } from '../../dist/asset-import/make-plan.js';
import { httpServer } from '../../dist/asset-import/server.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { mediaSites, newRequest, png } from '../core/media-site.js';
import { gitSource } from './git-source.js';

export const T = { timeout: 240_000 };

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const page = (id, body, fields = '') =>
  `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n${fields}---\n\n# ${id}\n\n${body}\n`;

/** An entry of the art manifest for `bytes`, as the source would have it. */
export const entryOf = (bytes, drive = 'drive-file-0001') => ({
  drive,
  sha256: sha256(bytes),
  size: bytes.length,
  type: 'png',
});

let shade = 0;
/** A picture nobody else has. */
export const newPicture = () => png(12, 8, { r: ++shade % 256, g: 40, b: shade >> 8 });

/**
 * Writes a folder: `pages` (id → [body, front matter fields]) and `art` (`<variant>/<key>` → bytes). Every picture
 * has its manifest entry; `idOf`: its id in Drive.
 */
export async function writeFolder(root, { pages, art }, idOf = () => undefined) {
  await mkdir(root, { recursive: true });
  for (const name of await readdir(root)) await rm(path.join(root, name), { recursive: true, force: true });
  const table = {};
  for (const [name, bytes] of Object.entries(art)) {
    const [variant, ...rest] = name.split('/');
    (table[rest.join('/')] ??= {})[variant] = entryOf(bytes, idOf(name, bytes));
    const file = path.join(root, '_art', `${name}.png`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeManifest(root, table);
  for (const [id, [body, fields]] of Object.entries(pages))
    await writeFile(path.join(root, `${id}.md`), page(id, body, fields));
}

export const manifestFile = (root) => path.join(root, 'art-manifest.json');
export const writeManifest = (root, art) =>
  writeFile(manifestFile(root), JSON.stringify({ schema: 'foliwake-art/1', art }));
export const readManifest = async (root) => JSON.parse(await readFile(manifestFile(root), 'utf8')).art;

/** What the pages of the tests hold: a shared picture used twice, a country's own, and each kind of place. */
export async function samplePages() {
  const [yieldSign, stop, stopGe, cover] = await Promise.all([1, 2, 3, 4].map(newPicture));
  const fence =
    '```component\nname: hero\ntitle: Signs\ndescription: All of them\nimage:\n  src: art:signs/stop\n  alt: Stop\n```';
  return {
    art: {
      'default/signs/yield': yieldSign,
      'default/signs/stop': stop,
      'ge/signs/stop': stopGe,
      'default/covers/main': cover,
    },
    pages: {
      signs: [`![Yield](art:signs/yield)\n\n![Again][y]\n\n[y]: art:signs/yield`, 'image: art:covers/main\n'],
      stop: ['![Stop](art:signs/stop)', ''],
      georgia: ['![Stop](art:signs/stop) and `![no](art:in/code)`', 'country: ge\n'],
      hero: [fence, ''],
    },
  };
}

/** The error of a command that was killed. */
export class Killed extends Error {}

/** `fromGit`: the pages come from a repository (git-source.js), else from a folder. `files`: the site's setting. */
export async function importSite({ fromGit = false, files } = {}) {
  const repository = fromGit ? await gitSource() : null;
  const t = await mediaSites({ ids: ['a'], ...(repository && { sources: repository.sources }), files });
  const site = (await loadProjectConfig({ file: t.project.file, env: process.env })).sites.get('a');
  const [source] = site.sources;
  const root = repository ? repository.clone(path.join(t.project.root, 'working-copy')) : source.settings.root;
  const server = await httpServer({ origin: t.api.base, site: 'a', token: t.key });
  const inventory = (library = null) => takeInventory({ site, source, root, library });
  const plan = async () => makePlan(server, source, await inventory());
  const settled = async (operation) => {
    const done = await t.author.operations.wait({ site: 'a', id: operation.id, until: 'commit', timeoutMs: 120_000 });
    if (done.state !== 'succeeded') throw new Error(JSON.stringify([done.error, done.result]));
    return done;
  };
  const releases = async () => t.operator.sites.status({ site: 'a' });
  return {
    ...t,
    async close() {
      await t.close();
      await repository?.close();
    },
    items: async () => (await t.author.media.list({ site: 'a', limit: 200 })).items,
    site,
    root,
    server,
    inventory,
    plan,
    write: (folder) => writeFolder(root, folder, repository?.picture),
    apply: async (made, options, through = server) => applyPlan(through, made, await inventory(), options),
    /** Every art key of the pages written as the item of its picture, by the uses of the plan. */
    async rewrite(made) {
      for (const file of (await readdir(root)).filter((name) => name.endsWith('.md'))) {
        const names = new Map(made.uses.filter((use) => use.source === file).map(({ key, to }) => [key, to]));
        const text = await readFile(path.join(root, file), 'utf8');
        await writeFile(
          path.join(root, file),
          text.replace(/art:([a-z/]+)/g, (all, key) => (names.has(key) ? `asset:${names.get(key)}` : all)),
        );
      }
    },
    async preview(pages = null) {
      await repository?.send(root, site);
      const now = (await releases()).preview?.site_release ?? null;
      return settled(await t.operator.channels.preview({ site: 'a', pages, expect: { preview: now } }));
    },
    async publish() {
      const expect = { preview: (await releases()).preview.site_release };
      const { pages } = await t.operator.pages.list({ site: 'a' });
      const ids = pages.map(({ id }) => id);
      return settled(await t.operator.channels.publish({ site: 'a', pages: ids, expect }));
    },
    /** The pages as they are here now, on live. */
    async goLive() {
      await this.preview();
      await this.publish();
    },
    /** An item a person makes, by hand and with a request of their own. */
    async person(at, bytes) {
      const file = await t.upload('a', bytes);
      const input = { site: 'a', request: newRequest(), path: at, file, allowDuplicate: true };
      return (await t.author.media.create(input)).item;
    },
  };
}

/** The server of an import that is killed at `point`, the first time a picture with `victim` comes there. */
export function killedAt(server, point, victim) {
  const at = (name, sha256Now) => {
    if (point === name && sha256Now === victim) throw new Killed(name);
  };
  return {
    ...server,
    async upload(file, bytes) {
      at('before the upload', file.sha256);
      await server.upload(file, bytes);
      at('after the upload', file.sha256);
    },
    async create(input) {
      const answer = await server.create(input);
      at('after the create, its answer lost', input.file.sha256);
      return answer;
    },
  };
}

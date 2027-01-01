// The example of a language switcher (examples/languages) as a site: its files laid over a site made by
// create-foliwake, which brings the loader and the styles. `endings`: the same site with the language at the end of
// each address, by other paths in the same files; the block is the same in both.
import '../isolate-ledger.js';
import { cp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { starterSite } from './helpers.js';

const EXAMPLE = fileURLToPath(new URL('../../examples/languages/', import.meta.url));

/** Where each page of the example is in a site whose addresses end with the language. */
const ENDING_PATHS = {
  '/': '/en',
  '/prices': '/prices/en',
  '/de': '/de',
  '/de/prices': '/prices/de',
  '/de/contact': '/contact/de',
};

/** The addresses of the example's pages in each form: its start pages, a page in both languages, a page alone. */
export const FORMS = {
  folders: { en: '/', de: '/de', prices: { en: '/prices', de: '/de/prices' }, alone: '/de/contact' },
  endings: { en: '/en', de: '/de', prices: { en: '/prices/en', de: '/prices/de' }, alone: '/contact/de' },
};

async function replaceIn(site, file, from, to) {
  const text = await readFile(path.join(site.cwd, file), 'utf8');
  if (!text.includes(from)) throw new Error(`"${from}" is not in ${file} of the example`);
  await site.write(file, text.replace(from, to));
}

async function moveToEndings(site) {
  await replaceIn(site, 'site.yaml', 'folders: { /: en, /de: de }', 'endings: { /en: en, /de: de }');
  await replaceIn(site, 'content/nav.md', '[English](/)', '[English](/en)');
  const files = await readdir(path.join(site.cwd, 'content'), { recursive: true });
  for (const file of files.filter((name) => name.endsWith('.md'))) {
    const text = await readFile(path.join(site.cwd, 'content', file), 'utf8');
    const from = /^path: (.*)$/m.exec(text)?.[1];
    const to = Object.hasOwn(ENDING_PATHS, from) ? ENDING_PATHS[from] : from;
    if (to !== from) await replaceIn(site, `content/${file}`, `path: ${from}`, `path: ${to}`);
  }
}

/** The example as a site in a folder of its own, in the form `folders` or `endings`. */
export async function exampleSite(form) {
  const site = await starterSite();
  await cp(EXAMPLE, site.cwd, { recursive: true });
  if (form === 'endings') await moveToEndings(site);
  return site;
}

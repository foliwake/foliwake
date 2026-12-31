// A generated site of any size: pages in several languages with fields and pictures. Everything about a page follows
// from the seed and its number, so the same options give the same bytes on every machine, and a larger site holds the
// smaller one.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { pngOf } from '../bench/lib/content.mjs';
import { randomOf } from '../bench/lib/random.mjs';

const LANGUAGES = ['en', 'de', 'fr'];
const LEVELS = ['first', 'middle', 'advanced'];
const TOPICS = ['garden', 'harbour', 'kitchen', 'library', 'meadow', 'workshop'];
const TEXTS_PER_FOLDER = 20;
const PICTURES_PER_PAGE = 2;

/** One page of the site. Pages next to each other are the translations of one text. */
function pageOf({ seed, languages, textsPerFolder }, number) {
  const random = randomOf(`${seed}/page/${number}`);
  const lang = languages[number % languages.length];
  const text = Math.floor(number / languages.length);
  const folder = `part-${Math.floor(text / textsPerFolder)}`;
  const id = `page-${number}`;
  return {
    id,
    lang,
    path: `/${lang}/${folder}/text-${text}`,
    file: `${lang}/${folder}/text-${text}.md`,
    title: `Text ${text} about the ${random.pick(TOPICS)}`,
    fields: { level: random.pick(LEVELS), number: String(text), topics: [random.pick(TOPICS), random.pick(TOPICS)] },
    pictures: Array.from({ length: PICTURES_PER_PAGE }, (_, n) => `${id}-${n}`),
  };
}

/** `textsPerFolder`: Infinity puts all pages of a language, and their pictures, into one folder. */
export function largeSite({ pages, seed = 'large-site', languages = LANGUAGES, textsPerFolder = TEXTS_PER_FOLDER }) {
  const list = Array.from({ length: pages }, (_, number) => pageOf({ seed, languages, textsPerFolder }, number));
  return { seed, languages, pages: list };
}

export const pictureBytes = (site, picture) => pngOf(`${site.seed}/${picture}`);

/** The Markdown of a page; another `revision` is another text. */
export function markdownOf(page, revision = 1) {
  const { level, number, topics } = page.fields;
  const front = ['---', `id: ${page.id}`, `path: ${page.path}`, `title: ${page.title}`, `lang: ${page.lang}`];
  const fields = [`level: ${level}`, `number: "${number}"`, `topics: [${topics.join(', ')}]`, '---'];
  const pictures = page.pictures.map((picture) => `![Picture ${picture}](./pictures/${picture}.png)`);
  const body = [`# ${page.title}`, `Revision ${revision} of ${page.id}.`, ...pictures];
  return `${[...front, ...fields].join('\n')}\n\n${body.join('\n\n')}\n`;
}

export async function writePage(root, page, revision) {
  await writeFile(path.join(root, page.file), markdownOf(page, revision));
}

/** The site as a folder of Markdown files with their pictures beside them. */
export async function writeFolder(site, root) {
  for (const folder of new Set(site.pages.map(({ file }) => path.dirname(file)))) {
    await mkdir(path.join(root, folder, 'pictures'), { recursive: true });
  }
  for (const page of site.pages) {
    await writePage(root, page);
    const pictures = path.join(root, path.dirname(page.file), 'pictures');
    for (const picture of page.pictures) {
      await writeFile(path.join(pictures, `${picture}.png`), pictureBytes(site, picture));
    }
  }
}

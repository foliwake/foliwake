// The site of the structured-content bench: site code with 50 collections (the per-site limit), Markdown sources
// synced into snapshots, `data` with the tables and pages, `more` and `rest` with the pages over what one source may
// list (5 000 items), and a local folder store. `events` has the most
// entities a referenced collection may have (5 000), each with a `ref` to a place; every page shows two events;
// one page holds the most uses a page may have (2 000), one binds all 50 collections under 32-character names.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const LIMITS = { entities: 5_000, collections: 50, uses: 2_000 };

const json = (value) => JSON.stringify(value);
const model = (fields, display) => ({ schema: 'foliwake-model/1', key: 'id', fields, display });
const field = (name, type = 'string', extra = {}) => ({ name, type, public: true, ...extra });

const MODELS = {
  event: model([field('id'), field('title'), field('summary'), field('place', 'ref', { collection: 'places' })], {
    label: 'title',
    title: 'place',
  }),
  place: model([field('id'), field('name')], { label: 'name' }),
  term: model([field('id'), field('label')], { label: 'label' }),
};

/** 48 more collections whose names have 32 characters: the binding of a page that names them all is the largest. */
export function longNames(count) {
  return Array.from(
    { length: count },
    (_, i) => `x${String(i).padStart(2, '0')}${'-long-collection-name-pad'.padEnd(29, 'x')}`,
  );
}

const collectionFile = (modelName, name) => ({
  schema: 'foliwake-collection/1',
  model: modelName,
  from: { source: 'data', path: `data/${name}.json` },
  rows: { acknowledge: `every row of ${name} is public` },
});

export const eventKey = (i) => `e${String(i).padStart(5, '0')}`;
export const placeKey = (i) => `p${String(i).padStart(3, '0')}`;
export const pageId = (i) => `page-${String(i).padStart(5, '0')}`;

/** Pages one source holds; the next ones are in the next source. */
export const PAGES_PER_SOURCE = 4_000;

/** The page sources, each a folder of the site and the path prefix of its pages: up to 12 000 pages. */
export const PAGE_SOURCES = ['data', 'more', 'rest'];

/** The folder (and path prefix) of page `i`. */
export const folderOf = (i) => PAGE_SOURCES[Math.floor(i / PAGES_PER_SOURCE)];

export const pagePath = (i) => `/${folderOf(i)}/${pageId(i)}`;

/** The events: a title shown, a summary no page shows, a place shown as the title. */
export function eventRows(entities, places, edit = {}) {
  return Array.from({ length: entities }, (_, i) => {
    const row = { id: eventKey(i), title: `Event ${i}`, summary: `Summary ${i}`, place: placeKey(i % places) };
    return edit[row.id] ? { ...row, ...edit[row.id] } : row;
  });
}

const placeRows = (places) => Array.from({ length: places }, (_, i) => ({ id: placeKey(i), name: `Place ${i}` }));

const pageText = (id, pagePath, body) => `---\nid: ${id}\npath: ${pagePath}\ntitle: ${id}\n---\n\n# ${id}\n\n${body}\n`;

/** The events page `i` shows: two, spread over the collection. */
export const eventsOf = (i, entities) => [eventKey(i % entities), eventKey((i * 7 + 3) % entities)];

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function writeCode(dir, names) {
  for (const sub of ['components', 'scripts', 'styles'])
    await cp(path.join(REPO, sub), path.join(dir, sub), { recursive: true });
  await mkdir(path.join(dir, 'models'), { recursive: true });
  await mkdir(path.join(dir, 'collections'), { recursive: true });
  for (const [name, value] of Object.entries(MODELS))
    await writeFile(path.join(dir, 'models', `${name}.json`), json(value));
  const files = { events: 'event', places: 'place', ...Object.fromEntries(names.map((name) => [name, 'term'])) };
  for (const [name, modelName] of Object.entries(files)) {
    await writeFile(path.join(dir, 'collections', `${name}.json`), json(collectionFile(modelName, name)));
  }
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Bench');
  git(dir, 'config', 'user.email', 'bench@example.invalid');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await writeFile(path.join(dir, '.git', 'info', 'exclude'), 'state/\nstore/\ncontent/\ndata/\nmore/\nrest/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'bench code');
}

async function writePages(dir, { pages, entities, names }) {
  const root = path.join(dir, 'data');
  await mkdir(path.join(root, 'data'), { recursive: true });
  for (const folder of PAGE_SOURCES) await mkdir(path.join(dir, folder), { recursive: true });
  for (let i = 0; i < pages; i++) {
    const body = eventsOf(i, entities)
      .map((key) => `\`events:${key}\``)
      .join(' and ');
    const file = path.join(dir, folderOf(i), `${pageId(i)}.md`);
    await writeFile(file, pageText(pageId(i), pagePath(i), `Seen: ${body}.`));
  }
  const cap = Array.from({ length: LIMITS.uses / 2 }, (_, i) => `\`events:${eventKey(i % entities)}\``).join('\n');
  await writeFile(path.join(root, 'cap.md'), pageText('cap', '/data/cap', cap));
  const all = ['`events:e00000`', '`places:p000`', ...names.map((name) => `\`${name}:t0\``)].join('\n');
  await writeFile(path.join(root, 'names.md'), pageText('names', '/data/names', all));
}

/** Writes the tables of the source; `edit` changes event rows by key. */
export async function writeTables(root, { entities, places, names }, edit = {}) {
  const tables = path.join(root, 'data');
  await writeFile(path.join(tables, 'events.json'), json(eventRows(entities, places, edit)));
  await writeFile(path.join(tables, 'places.json'), json(placeRows(places)));
  for (const name of names) await writeFile(path.join(tables, `${name}.json`), json([{ id: 't0', label: name }]));
}

/** The bench site in `dir`: code, the two Markdown sources, the store folder. */
export async function writeBenchSite(dir, shape) {
  const names = longNames(LIMITS.collections - 2);
  await writeCode(dir, names);
  await mkdir(path.join(dir, 'content'), { recursive: true });
  await writeFile(path.join(dir, 'content', 'index.md'), pageText('home', '/', 'Home.'));
  await writePages(dir, { ...shape, names });
  await writeTables(path.join(dir, 'data'), { ...shape, names });
  await mkdir(path.join(dir, 'store', 'bench'), { recursive: true, mode: 0o700 });
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    ...PAGE_SOURCES.map((id) => ({ id, plugin: 'local-markdown', owns: [`/${id}`], settings: { root: `./${id}` } })),
  ];
  return { names, sources, storeConfig: { endpoint: pathToFileURL(path.join(dir, 'store')).href, bucket: 'bench' } };
}

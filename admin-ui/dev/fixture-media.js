// @ts-check
// Fixture answers of the read procedures of `media.*`, for UI development: two pictures nobody can change. There are no
// bytes behind them, so their thumbnails show the icon of a missing picture.
const AT = '2026-11-02T09:00:00Z';

/** @param {string} path @param {number} n @param {{ alt: any, tags: string[] }} words */
function picture(path, n, { alt, tags }) {
  const file = { sha256: String(n).repeat(64), ext: 'png', bytes: 180_000 * n };
  const version = { n: 1, ...file, at: AT, by: 'fixture' };
  const id = `as_${String(n).repeat(20)}`;
  const title = path.split('/').at(-1) ?? path;
  const item = { id, path, kind: 'image', title, alt, tags, rev: 1 };
  return { ...item, aliases: [], created: { at: AT, by: 'fixture' }, current: 1, versions: [version] };
}

const PICTURES = [
  picture('signs/no-entry-for-vehicles-over-the-indicated-length', 1, { alt: null, tags: [] }),
  picture('welcome', 2, { alt: { en: 'A road at dawn' }, tags: ['hero'] }),
];

/** @param {ReturnType<typeof picture>} item */
const rowOf = ({ id, path, kind, title, alt, tags, rev, versions: [current] }) => {
  return { id, path, kind, title, alt, tags, rev, current };
};

/** @type {Record<string, (input: any) => unknown>} */
export const FIXTURE_MEDIA_PROCEDURES = {
  'media.list': ({ folder }) => {
    const items = PICTURES.filter(({ path }) => folder === undefined || path.startsWith(`${folder}/`)).map(rowOf);
    return { items, total: items.length, cursor: null };
  },
  'media.get': ({ item }) => PICTURES.find(({ id, path }) => item === `~${id}` || item === path),
  'media.uses': ({ item }) => {
    const { id = '', current = 1 } =
      PICTURES.find((picture) => item === `~${picture.id}` || item === picture.path) ?? {};
    const none = { pages: 0, versions: [] };
    const sources = { has: 0, gone: 0, unknown: 0 };
    return { item: id, current, rev: 1, live: none, preview: none, sources, total: 0, pages: [] };
  },
  'media.tree': ({ folder }) =>
    folder === undefined
      ? { folder: null, items: 1, folders: [{ name: 'signs', path: 'signs', items: 1, folders: 0 }] }
      : { folder, items: 1, folders: [] },
  'media.tags': () => ({ tags: [{ tag: 'hero', items: 1 }], total: 1 }),
};

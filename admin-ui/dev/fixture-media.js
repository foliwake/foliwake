// @ts-check
// Fixture answers of the read procedures of `media.*`, for UI development: two pictures and one in the trash, which
// nobody can change. There are no bytes behind them, so their thumbnails show the icon of a missing picture.
const AT = '2026-11-02T09:00:00Z';

/**
 * @param {string} path
 * @param {number} n
 * @param {{ alt: any, tags: string[], trashed?: { at: string, by: string } }} words
 */
function picture(path, n, { alt, tags, trashed }) {
  const file = {
    sha256: String(n).repeat(64),
    ext: 'png',
    bytes: 180_000 * n,
    original: /** @type {string | null} */ (null),
  };
  const version = { n: 1, ...file, at: AT, by: 'fixture' };
  const id = `as_${String(n).repeat(20)}`;
  const title = path.split('/').at(-1) ?? path;
  const item = {
    id,
    path,
    kind: 'image',
    title,
    alt,
    tags,
    rev: 1,
    state: trashed ? 'trashed' : 'active',
    trashed: trashed ?? null,
  };
  return { ...item, aliases: [], created: { at: AT, by: 'fixture' }, current: 1, versions: [version] };
}

/** A file that is only downloaded, beside the pictures. */
function manual() {
  const made = picture('manuals/engine', 4, { alt: null, tags: [] });
  const versions = made.versions.map((version) => ({ ...version, ext: 'fwdl', original: 'pdf' }));
  return { ...made, kind: 'file', versions };
}

const PICTURES = [
  picture('signs/no-entry-for-vehicles-over-the-indicated-length', 1, { alt: null, tags: [] }),
  manual(),
  picture('welcome', 2, { alt: { en: 'A road at dawn' }, tags: ['hero'] }),
  picture('signs/old-map', 3, { alt: 'A map', tags: [], trashed: { at: AT, by: 'fixture' } }),
];

/** @param {ReturnType<typeof picture>} item */
const rowOf = ({ aliases: _aliases, created: _created, versions: [current], ...fields }) => ({ ...fields, current });

/** @param {string} name */
const folderOf = (name) => ({ name, path: name, items: 1, folders: 0 });

/** @param {{ folder?: string, kind?: string, tags?: string[], trashed?: boolean }} filters */
function listed({ folder, kind, tags = [], trashed = false }) {
  const ofState = PICTURES.filter(({ state }) => (state === 'trashed') === trashed);
  const ofKind = ofState.filter((item) => kind === undefined || item.kind === kind);
  const tagged = ofKind.filter((item) => tags.every((tag) => item.tags.includes(tag)));
  return tagged.filter(({ path }) => folder === undefined || path.startsWith(`${folder}/`)).map(rowOf);
}

const FIXTURE_PREVIEW = `sr_${'0'.repeat(32)}`;
const NO_TABLE = {
  configured: false,
  tables: [],
  accepted: true,
  fingerprint: '',
  skipped: [],
  examples: [],
  rows: 0,
  omitted: 0,
  errors: 0,
  notes: 0,
};

/** @type {Record<string, (input: any) => unknown>} */
export const FIXTURE_MEDIA_PROCEDURES = {
  // The fixture sites name no redirect table: the Redirects screen says how to begin.
  'redirects.list': () => ({ live: null, preview: FIXTURE_PREVIEW, rows: [], withheld: 0, total: 0, cursor: null }),
  'redirects.check': () => ({ ...NO_TABLE, release: FIXTURE_PREVIEW, problems: [], total: 0, cursor: null }),
  'media.list': (input) => {
    const items = listed(input);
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
  // As `media.uses` above says of each of them, no page shows any.
  'media.unused': (input) => {
    const release = { state: 'read', release: 'sr_fixture', pages: 12 };
    const rows = listed(input).map(({ id, path, kind, title, current }) => {
      if (current === undefined) throw new Error(`${path} has no version.`);
      const { n, bytes, at, original } = current;
      return { id, path, kind, title, original, current: { n, bytes, at } };
    });
    const bytes = rows.reduce((sum, { current }) => sum + current.bytes, 0);
    const answer = { complete: true, total: rows.length, bytes, items: rows };
    return { live: release, preview: release, catalog: { revision: 4 }, ...answer };
  },
  'media.tree': ({ folder }) =>
    folder === undefined
      ? { folder: null, items: 1, folders: [folderOf('manuals'), folderOf('signs')] }
      : { folder, items: 1, folders: [] },
  'media.tags': () => ({ tags: [{ tag: 'hero', items: 1 }], total: 1 }),
};

// Temporary sites with data files for the data tests (src/content/page-data.ts).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';

export const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };

export const TROOPS = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { n: 1 },
      geometry: {
        type: 'LineString',
        coordinates: [
          [24, 54.9],
          [25, 55],
        ],
      },
    },
    { type: 'Feature', properties: { n: 2 }, geometry: { type: 'Point', coordinates: [37.6, 55.7] } },
  ],
};

const STORY = {
  fields: [
    { name: 'title', type: 'heading', level: 2 },
    { name: 'intro', type: 'text', min: 0 },
    { name: 'layers', type: 'list', min: 0 },
  ],
};
export const PACK = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { 'story-map': STORY } })).pack;

/** Writes `files` (content-relative path → text or bytes) into a new temporary site; returns its folder. */
export async function siteWith(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-data-'));
  for (const [file, value] of Object.entries(files)) {
    const target = path.join(dir, 'content', ...file.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    const bytes = typeof value === 'string' || value instanceof Uint8Array ? value : JSON.stringify(value);
    await writeFile(target, bytes);
  }
  return dir;
}

/** A page file with front matter and `body`. */
export function pageText(body, { authoring = null } = {}) {
  const dialect = authoring ? `authoring: ${authoring}\n` : '';
  return `---\nid: p\npath: /p\ntitle: P\nlang: en\n${dialect}---\n# P\n\n${body}\n`;
}

/** Builds the site of `files` (with `data` unless it is null) and returns its one page; the folder is removed. */
export async function buildPage(files, { data = DATA } = {}) {
  const dir = await siteWith(files);
  try {
    const built = await buildSite({ cwd: dir, siteBlocks: { pack: PACK }, data });
    return built.pages.find((p) => p.source === 'p.md');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The opening tag of a data link as the engine writes it (plain names only: nothing is escaped here). */
export function dataLinkTag({ href, title = null, type = 'application/geo+json', kind = 'geojson', name }) {
  const titled = title === null ? '' : ` title="${title}"`;
  return `<a href="${href}"${titled} type="${type}" data-file="${kind}" data-file-name="${name}">`;
}

/** The tag of a link to `data/troops.geojson` in dev. */
export const TROOPS_LINK = dataLinkTag({ href: '/media/data/troops.geojson', name: 'troops.geojson' });

export const errors = (p) => p.diagnostics.filter((d) => d.severity === 'error');
export const warnings = (p) => p.diagnostics.filter((d) => d.severity === 'warning');

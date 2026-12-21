// A workspace with the collections `events` (a text label) and `marks` (a code picture), read from JSON tables of
// the content folder, for the tests of `foliwake dev` with collections. Not a test file: the tests import it.
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { devCollections } from '../../dist/collections/dev-inputs.js';
import { startDevServer } from '../../dist/server/server.js';
import { PROJECT_ROOT } from './helpers.js';

export const T = { timeout: 60_000 };
const run = promisify(execFile);
const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');

const EVENT = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', required: true, public: true },
  ],
  display: { label: 'title' },
};

const MARK = {
  schema: 'foliwake-model/1',
  key: 'code',
  fields: [
    { name: 'code', type: 'string', public: true },
    { name: 'image', type: 'file', kinds: ['image'], from: 'code', public: true },
    { name: 'name', type: 'string', public: true },
  ],
  display: { image: 'image', alt: 'name' },
};

export const collection = (model, table, source = 'content') => ({
  schema: 'foliwake-collection/1',
  model,
  from: { source, path: `data/${table}.json` },
  rows: { acknowledge: `every row of ${table} is public` },
});

export const EVENTS = [
  { id: 'qld-1859', title: 'Queensland' },
  { id: 'nsw-1788', title: 'New South Wales' },
];

export const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>\n';
const BODY = 'See [the north](events:qld-1859), then `events:nsw-1788`. Stop at `marks:round`.';
export const PAGE = `---\nid: history\npath: /history\ntitle: History\n---\n\n# History\n\n${BODY}\n`;

export const FILES = {
  'models/event.json': EVENT,
  'models/mark.json': MARK,
  'collections/events.json': collection('event', 'events'),
  'collections/marks.json': collection('mark', 'marks'),
  'collections/marks/round.svg': SVG,
  'content/data/events.json': EVENTS,
  'content/data/marks.json': [{ code: 'round', image: 'round.svg', name: 'A round mark' }],
  'content/history.md': PAGE,
};

/** Writes files by path below `root`; a value that is not a string is written as JSON. */
export async function writeFiles(root, files) {
  for (const [file, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  }
}

/** A dev server of the site's code root; `collections` as `foliwake dev` makes them from the site's configuration. */
export async function serve(site, { contentFolder = null, ...options } = {}) {
  const logs = [];
  const collections = devCollections(site, contentFolder);
  const log = (text) => logs.push(text);
  const server = await startDevServer({ cwd: site.codeRoot, port: 0, log, collections, ...options });
  const { address, port } = server.address();
  const close = () => new Promise((resolve) => server.close(resolve));
  return { origin: `http://${address}:${port}`, logs, close };
}

/** The output of `foliwake page check`, with more arguments. */
export async function check(cwd, file, ...args) {
  try {
    return (await run(process.execPath, [CLI, 'page', 'check', '--config', file, ...args], { cwd })).stdout;
  } catch (error) {
    return error.stdout;
  }
}

/** Resolves once `condition()` holds; fails after 15 s. */
export async function until(condition, what) {
  const deadline = Date.now() + 15_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

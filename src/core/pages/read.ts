// The work of `pages.tree`, `pages.list` and `pages.search` (router.ts checks the grant first): each
// reads the kept view of the site's pages (view.ts) and answers a part of it.
import type { z } from 'zod';

import { refusal } from '../errors.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { answersOf } from './answer.js';
import { decodeCursor, encodeCursor, pageOf } from './cursor.js';
import { type FolderIndex, type FolderNode, type FolderSummary, ROOT, ancestorsOf } from './folders.js';
import type { PageRow } from './page-rows.js';
import type { PageAnswer, listInput, listSchema, searchInput, searchSchema, treeInput, treeSchema } from './schemas.js';
import { type PagesView, readView } from './view.js';

type Tree = z.output<typeof treeSchema>;

/** At most this many pages need attention in the first answer of `/`; `total` says how many there are. */
const ATTENTION_LIMIT = 500;

const releasesOf = (view: PagesView) => ({
  preview: view.preview,
  live: view.live,
  editsKnown: view.editsKnown,
  dataKnown: view.dataKnown,
});

/** Needs attention: publishing changes it, or a new preview would. */
const needsAttention = (row: PageRow): boolean => row.publishable || row.edited || row.dataUpdated;

/** The summaries of `folders` and of every folder above them, in path order (the root left out). */
function foldersAbove(index: FolderIndex, folders: Iterable<string>): FolderSummary[] {
  const paths = new Set<string>();
  for (const folder of folders) for (const path of ancestorsOf(folder)) paths.add(path);
  return [...paths].sort().map((path) => index.get(path)!.summary);
}

function attentionOf(view: PagesView, answer: (row: PageRow) => PageAnswer): NonNullable<Tree['attention']> {
  const rows = view.rows.filter(needsAttention);
  const shown = rows.slice(0, ATTENTION_LIMIT);
  const folders = foldersAbove(
    view.folders,
    shown.map((row) => row.folder),
  );
  return { total: rows.length, pages: shown.map(answer), folders };
}

function folderOf(view: PagesView, path: string): FolderNode {
  const node = view.folders.get(path);
  if (!node) throw refusal('FOLDER_UNKNOWN', 'not_found', 'There is no such folder in this preview.');
  return node;
}

export async function readTree(runtime: CoreRuntime, site: CoreSite, input: z.output<typeof treeInput>): Promise<Tree> {
  const view = await readView(runtime, site.id, input.preview);
  const node = folderOf(view, input.path);
  const scope = `tree:${input.path}`;
  const after = decodeCursor(input.cursor, view, scope);
  const { page, more } = pageOf(node.pages, after, input.limit ?? 100);
  const answer = answersOf(view, site);
  const tree: Tree = {
    ...releasesOf(view),
    folder: node.summary,
    folders: node.folders.map((path) => view.folders.get(path)!.summary),
    pages: page.map(answer),
    cursor: more ? encodeCursor(view, scope, page.at(-1)!) : null,
  };
  if (input.path === ROOT && after === null) tree.attention = attentionOf(view, answer);
  return tree;
}

type ListFilter = z.output<typeof listInput>['filter'];

const FILTERS: Record<NonNullable<ListFilter>, (row: PageRow) => boolean> = {
  toPublish: (row) => row.publishable,
  notLive: (row) => row.status === 'new',
  edited: (row) => row.edited,
  dataUpdated: (row) => row.dataUpdated,
  attention: needsAttention,
};

function keeps(filter: ListFilter, source: string | undefined): (row: PageRow) => boolean {
  const kept = filter ? FILTERS[filter] : () => true;
  return (row) => kept(row) && (source === undefined || row.source === source);
}

export async function readList(
  runtime: CoreRuntime,
  site: CoreSite,
  input: z.output<typeof listInput>,
): Promise<z.output<typeof listSchema>> {
  const view = await readView(runtime, site.id, input.preview);
  const scope = `list:${JSON.stringify([input.filter ?? null, input.source ?? null])}`;
  const after = decodeCursor(input.cursor, view, scope);
  const rows =
    input.filter || input.source !== undefined ? view.rows.filter(keeps(input.filter, input.source)) : view.rows;
  const { page, more } = pageOf(rows, after, input.limit ?? 50);
  return {
    ...releasesOf(view),
    total: rows.length,
    pages: page.map(answersOf(view, site)),
    cursor: more ? encodeCursor(view, scope, page.at(-1)!) : null,
  };
}

/** Lower case and composed, as the rows keep their titles and paths for search. */
const needleOf = (q: string): string => q.normalize('NFC').toLowerCase();

export async function searchPages(
  runtime: CoreRuntime,
  site: CoreSite,
  input: z.output<typeof searchInput>,
): Promise<z.output<typeof searchSchema>> {
  const view = await readView(runtime, site.id, input.preview);
  const needle = needleOf(input.q);
  const kept = keeps(undefined, input.source);
  const matches = view.rows.filter((row) => kept(row) && row.haystack.includes(needle));
  const shown = matches.slice(0, input.limit ?? 50);
  return {
    ...releasesOf(view),
    total: matches.length,
    pages: shown.map(answersOf(view, site)),
    folders: foldersAbove(
      view.folders,
      shown.map((row) => row.folder),
    ),
  };
}

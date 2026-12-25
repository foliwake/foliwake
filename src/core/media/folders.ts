// The folders and tags of the catalog, for people who browse it. A folder is no record of its own: it is there while
// the path of an item the caller may read is below it.
import type { z } from 'zod';

import type { Media } from './access.js';
import { readableItems } from './lookup.js';
import type { FolderView, MediaTree, TagList, treeInput } from './schemas.js';

/** The most tags an answer holds, the most used first. */
const TAGS_MAX = 200;

type Counted = FolderView & { children: Set<string> };

/** Counts an item, by its path below the folder that is listed, in the subfolder that holds it. */
function countIn(folders: Map<string, Counted>, prefix: string, rest: string[]): void {
  const [name, child] = rest as [string, string];
  const found = folders.get(name) ?? { name, path: `${prefix}${name}`, items: 0, folders: 0, children: new Set() };
  found.items += 1;
  if (rest.length > 2) found.children.add(child);
  folders.set(name, found);
}

/** One folder (absent: the top): how many items are right in it, and its subfolders with what is below them. */
export async function treeOf(media: Media, { folder }: z.output<typeof treeInput>): Promise<MediaTree> {
  const { state } = await media.catalog.read();
  const prefix = folder === undefined ? '' : `${folder}/`;
  const folders = new Map<string, Counted>();
  let items = 0;
  for (const { path } of readableItems(media, state)) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length).split('/');
    if (rest.length === 1) items += 1;
    else countIn(folders, prefix, rest);
  }
  const views = [...folders.values()].map(({ children, ...view }) => ({ ...view, folders: children.size }));
  return { folder: folder ?? null, items, folders: views.sort((a, b) => (a.name < b.name ? -1 : 1)) };
}

/** The tags in use and how many items have each. */
export async function tagsOf(media: Media): Promise<TagList> {
  const { state } = await media.catalog.read();
  const counts = new Map<string, number>();
  for (const { tags } of readableItems(media, state)) {
    for (const tag of new Set(tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const all = [...counts].map(([tag, items]) => ({ tag, items }));
  all.sort((a, b) => b.items - a.items || (a.tag < b.tag ? -1 : 1));
  return { tags: all.slice(0, TAGS_MAX), total: all.length };
}

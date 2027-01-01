// The selection of Pages as rules, so a whole folder can be ticked without loading its pages: a folder rule
// ticks or unticks every page to publish beneath it, a page rule one page; the nearest rule around a page
// decides, as the server resolves `select` (src/core/pages/select.ts). It starts as «everything to publish»
// (the folder `/` ticked); unticking a page under a ticked folder is an exception, not a new list.
// Pure: test/admin-ui/select-rules.test.js runs it in node.
import type { PageSelect } from '../../api/pages-types';

export const ROOT = '/';

export interface PageRule {
  on: boolean;
  /** The folder the page is listed in (the API's `folder`). */
  folder: string;
}

export interface Selection {
  folders: ReadonlyMap<string, boolean>;
  pages: ReadonlyMap<string, PageRule>;
}

/** What the selection needs of a page: its ID and the folder it is listed in. */
export interface PageRef {
  id: string;
  folder: string;
}

export const everything = (): Selection => ({ folders: new Map([[ROOT, true]]), pages: new Map() });

export const nothing = (): Selection => ({ folders: new Map(), pages: new Map() });

export function parentOf(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? ROOT : path.slice(0, cut);
}

/** Whether `path` is `folder` or lies beneath it. */
export function isWithin(path: string, folder: string): boolean {
  return folder === ROOT || path === folder || path.startsWith(`${folder}/`);
}

/** The nearest folder rule at `folder` or above it; false when there is none. */
export function ruleAt(selection: Selection, folder: string): boolean {
  for (let path = folder; ; path = parentOf(path)) {
    const rule = selection.folders.get(path);
    if (rule !== undefined) return rule;
    if (path === ROOT) return false;
  }
}

/** The rule a folder would have without its own: the nearest one above it. */
const inheritedBy = (selection: Selection, folder: string): boolean =>
  folder === ROOT ? false : ruleAt(selection, parentOf(folder));

export function isPageSelected(selection: Selection, page: PageRef): boolean {
  return selection.pages.get(page.id)?.on ?? ruleAt(selection, page.folder);
}

/** A folder's checkbox: all, some or none of the pages to publish beneath it. */
export function folderState(selection: Selection, folder: string): 'all' | 'some' | 'none' {
  const base = ruleAt(selection, folder);
  const inside = (path: string) => path !== folder && isWithin(path, folder);
  const folderDiffers = [...selection.folders].some(([path, on]) => inside(path) && on !== base);
  const pageDiffers = [...selection.pages.values()].some((rule) => isWithin(rule.folder, folder) && rule.on !== base);
  if (folderDiffers || pageDiffers) return 'some';
  return base ? 'all' : 'none';
}

/** Ticks or unticks a whole folder: the rules beneath it go, and it keeps a rule only when it differs. */
export function setFolder(selection: Selection, folder: string, on: boolean): Selection {
  const folders = new Map([...selection.folders].filter(([path]) => !isWithin(path, folder)));
  const pages = new Map([...selection.pages].filter(([, rule]) => !isWithin(rule.folder, folder)));
  const next = { folders, pages };
  if (inheritedBy(next, folder) !== on) folders.set(folder, on);
  return next;
}

/** Ticks or unticks pages one by one (a page, or the matches of a search inside a folder). */
export function setPages(selection: Selection, refs: readonly PageRef[], on: boolean): Selection {
  const pages = new Map(selection.pages);
  for (const ref of refs) {
    pages.delete(ref.id);
    if (ruleAt(selection, ref.folder) !== on) pages.set(ref.id, { on, folder: ref.folder });
  }
  return { folders: selection.folders, pages };
}

/**
 * How many pages the selection publishes, from the folders' counts of pages to publish (`toPublish`):
 * each rule adds or takes away what it changes from the rule above it. Null while a ruled folder's count
 * is unknown.
 */
export function selectedCount(selection: Selection, toPublish: (folder: string) => number | undefined): number | null {
  let count = 0;
  for (const [folder, on] of selection.folders) {
    const pages = toPublish(folder);
    if (pages === undefined) return null;
    if (on !== inheritedBy(selection, folder)) count += on ? pages : -pages;
  }
  for (const rule of selection.pages.values()) {
    if (rule.on !== ruleAt(selection, rule.folder)) count += rule.on ? 1 : -1;
  }
  return count;
}

/** The `select` of `channels.changes` and `channels.publish`; null when nothing is ticked. */
export function toSelect(selection: Selection): PageSelect | null {
  const pick = <T>(entries: Iterable<[string, T]>, keep: (value: T) => boolean) =>
    [...entries].filter(([, value]) => keep(value)).map(([key]) => key);
  const folders = pick(selection.folders, (on) => on);
  const pages = pick(selection.pages, (rule) => rule.on);
  if (folders.length === 0 && pages.length === 0) return null;
  const excludeFolders = pick(selection.folders, (on) => !on);
  const exclude = pick(selection.pages, (rule) => !rule.on);
  return {
    ...(folders.length ? { folders } : {}),
    ...(pages.length ? { pages } : {}),
    ...(excludeFolders.length ? { excludeFolders } : {}),
    ...(exclude.length ? { exclude } : {}),
  };
}

/** The folder each page of a preview is listed in, by page ID. */
export type FolderOf = ReadonlyMap<string, string>;

/** The selection with its pages in the folders where the preview has them now: a page may have moved. */
export function settled(selection: Selection, folderOf: FolderOf): Selection {
  const placed = [...selection.pages].map(([id, { on, folder }]) => {
    return [id, { on, folder: folderOf.get(id) ?? folder }] as const;
  });
  return { folders: selection.folders, pages: new Map(placed) };
}

/**
 * The selection as it applies to a preview: without the rules of pages and folders that the preview does not have,
 * which the server would refuse. The selection itself keeps them: the page may come back.
 */
export function fittedTo(selection: Selection, folderOf: FolderOf): Selection {
  const known = new Set([ROOT]);
  for (const start of folderOf.values()) for (let path = start; path !== ROOT; path = parentOf(path)) known.add(path);
  const folders = new Map([...selection.folders].filter(([path]) => known.has(path)));
  const pages = new Map([...settled(selection, folderOf).pages].filter(([id]) => folderOf.has(id)));
  return { folders, pages };
}

/** Whether the selection is still «everything to publish». */
export function isEverything(selection: Selection): boolean {
  return selection.pages.size === 0 && selection.folders.size === 1 && selection.folders.get(ROOT) === true;
}

/**
 * The selection as it can be published now: without the page rules of pages that cannot be. For counting and drawing
 * only. The selection itself keeps every rule: such a page may be publishable again. The same object when none.
 */
export function publishableNow(selection: Selection, publishable: ReadonlySet<string>): Selection {
  const pages = new Map([...selection.pages].filter(([id]) => publishable.has(id)));
  return pages.size === selection.pages.size ? selection : { folders: selection.folders, pages };
}

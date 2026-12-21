// The Pages API of core for large sites (docs/contracts/pages-api.md): one folder of the tree, one page of a
// flat list, or a search at a time, and a selection by folders that the server resolves. The wire shapes are
// core-contract's `pages.tree`, `pages.list`, `pages.search` and `channels.changes` with `select`.

export type PageStatus = 'new' | 'changed' | 'moved' | 'same' | 'live-only';

/** One page as the Pages API answers it. */
export interface PageAnswer {
  id: string;
  path: string;
  title: string | null;
  /** The folder it is listed in: its parent path, or its own path when it is a folder's own page. */
  folder: string;
  status: PageStatus;
  publishable: boolean;
  /** The source changed after the preview was built (a new preview would show it). */
  edited: boolean;
  /** Data it shows from collections changed since its preview (a new preview would show it). */
  dataUpdated: boolean;
  livePath: string | null;
  source: string | null;
  shared: 'header' | 'footer' | null;
  links: { preview: string | null; live: string | null };
}

/** A folder's counts at every depth beneath it, and what it holds directly. */
export interface FolderSummary {
  path: string;
  label: string;
  pages: number;
  toPublish: number;
  notLive: number;
  edited: number;
  dataUpdated: number;
  children: { folders: number; pages: number };
}

interface Releases {
  preview: string | null;
  live: string | null;
  editsKnown: boolean;
  dataKnown: boolean;
}

export interface PagesTree extends Releases {
  folder: FolderSummary;
  folders: FolderSummary[];
  pages: PageAnswer[];
  cursor: string | null;
  /** Only in the first answer of `/`: the pages that need attention and every folder above them. */
  attention?: { total: number; pages: PageAnswer[]; folders: FolderSummary[] };
}

export interface PagesList extends Releases {
  total: number;
  pages: PageAnswer[];
  cursor: string | null;
}

export interface PagesSearch extends Releases {
  total: number;
  pages: PageAnswer[];
  folders: FolderSummary[];
}

export type PagesFilter = 'toPublish' | 'notLive' | 'edited' | 'dataUpdated' | 'attention';

/** What a publication takes; the server resolves it against the reviewed preview. */
export interface PageSelect {
  pages?: string[];
  folders?: string[];
  exclude?: string[];
  excludeFolders?: string[];
}

/** `channels.changes` with `select`: what a publication of it would send. */
export interface SelectedChanges {
  preview: string;
  live: string | null;
  pages: { id: string; path: string; change: 'new' | 'changed' }[];
  onlyLive: { id: string; path: string }[];
  selected: PageAnswer[];
}

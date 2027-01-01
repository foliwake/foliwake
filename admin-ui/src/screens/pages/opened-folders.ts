// The folders a person opened and closed in the tree of Pages, kept apart from what was read: a new preview is read
// from the top, and then looks as it did before. Pure: test/admin-ui/opened-folders.test.js runs it in node.

export interface OpenedFolders {
  /** «Expand all» or «Collapse all», whichever was last; null: neither. */
  all: 'open' | 'closed' | null;
  /** Folders toggled since. */
  folders: ReadonlyMap<string, boolean>;
}

export const untouched: OpenedFolders = { all: null, folders: new Map() };

export const allFolders = (all: 'open' | 'closed'): OpenedFolders => ({ all, folders: new Map() });

export const withToggled = (opened: OpenedFolders, path: string, on: boolean): OpenedFolders => ({
  ...opened,
  folders: new Map(opened.folders).set(path, on),
});

/** The open folders of a tree that was read anew, where `arrived` would be open by themselves. */
export function openedAgain(opened: OpenedFolders, arrived: ReadonlySet<string>): Set<string> {
  const open = new Set(opened.all === 'closed' ? [] : arrived);
  for (const [path, on] of opened.folders) {
    if (on) open.add(path);
    else open.delete(path);
  }
  return open;
}

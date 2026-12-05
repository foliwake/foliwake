// Keyboard of the Pages list (WAI-ARIA APG «Treegrid»): the table is one tab stop (roving tabindex);
// ↑ ↓ Home End move; → opens a folder, reads the rest of a partly read one, or steps into it; ← closes it or
// steps to the parent; Space ticks; Enter opens the page drawer or toggles the folder. Focus follows the row
// by its key, not its DOM node, so rows that come and go keep it.
import { useRef, useState, type KeyboardEvent } from 'react';

import type { Row } from './tree-model';

export interface RowActions {
  toggleFolder: (path: string, open: boolean) => void;
  showAll: (path: string) => void;
  tick: (row: Row) => void;
  openPage: (id: string) => void;
}

/** The row above `index` with a smaller depth: the folder that holds it. */
function parentIndex(rows: readonly Row[], index: number): number {
  const depth = rows[index]?.depth ?? 0;
  for (let i = index - 1; i >= 0; i -= 1) if ((rows[i]?.depth ?? 0) < depth) return i;
  return -1;
}

function arrowRight(row: Row, index: number, rows: readonly Row[], actions: RowActions, go: (i: number) => void) {
  if (row.kind !== 'folder') return;
  if (!row.open) actions.toggleFolder(row.path, true);
  else if (row.known !== null) actions.showAll(row.path);
  else if ((rows[index + 1]?.depth ?? 0) > row.depth) go(index + 1);
}

function arrowLeft(row: Row, index: number, rows: readonly Row[], actions: RowActions, go: (i: number) => void) {
  if (row.kind === 'folder' && row.open) actions.toggleFolder(row.path, false);
  else {
    const parent = parentIndex(rows, index);
    if (parent >= 0) go(parent);
  }
}

function enter(row: Row, actions: RowActions) {
  if (row.kind === 'page') actions.openPage(row.page.id);
  if (row.kind === 'folder') actions.toggleFolder(row.path, !row.open);
}

export function useRowsKeys(rows: readonly Row[], actions: RowActions) {
  const [active, setActive] = useState<string | null>(null);
  const body = useRef<HTMLTableSectionElement>(null);
  const focusable = rows.filter((row) => row.kind === 'page' || row.kind === 'folder');
  const activeKey = active !== null && focusable.some((r) => r.key === active) ? active : (focusable[0]?.key ?? null);

  const focusRow = (key: string) => {
    setActive(key);
    window.requestAnimationFrame(() => {
      const target = body.current?.querySelector<HTMLElement>(`tr[data-tree-key="${CSS.escape(key)}"]`);
      target?.focus();
      target?.scrollIntoView({ block: 'nearest' });
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, row: Row, index: number) => {
    if (event.target !== event.currentTarget) return;
    const go = (i: number) => {
      const target = focusable[Math.max(0, Math.min(focusable.length - 1, i))];
      if (target) focusRow(target.key);
    };
    const keys: Record<string, () => void> = {
      ArrowDown: () => go(index + 1),
      ArrowUp: () => go(index - 1),
      Home: () => go(0),
      End: () => go(focusable.length - 1),
      ArrowRight: () => arrowRight(row, index, focusable, actions, go),
      ArrowLeft: () => arrowLeft(row, index, focusable, actions, go),
      ' ': () => actions.tick(row),
      Enter: () => enter(row, actions),
    };
    const handle = keys[event.key];
    if (!handle) return;
    event.preventDefault();
    handle();
  };

  /** The roving attributes of a page or folder row. */
  const rowProps = (row: Row) => ({
    'data-tree-key': row.key,
    tabIndex: row.key === activeKey ? 0 : -1,
    onKeyDown: (event: KeyboardEvent<HTMLTableRowElement>) =>
      onKeyDown(
        event,
        row,
        focusable.findIndex((r) => r.key === row.key),
      ),
    onFocus: () => setActive(row.key),
  });

  return { body, rowProps };
}

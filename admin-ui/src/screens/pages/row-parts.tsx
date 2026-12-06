// What the rows of the Pages list share: the columns, the row and cell classes, the indentation by level and
// the search highlight.
import type { CSSProperties, HTMLAttributes } from 'react';

import { hitAreaClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export interface Columns {
  pick: boolean;
  mark: boolean;
  source: boolean;
}

/** The row's place in the tree and the roving focus (PagesSheet.tsx). */
export type RowProps = HTMLAttributes<HTMLTableRowElement> & { 'data-tree-key': string };

export const ROW =
  'group/row hover:bg-muted/40 border-b outline-none focus-visible:bg-accent/40 data-[selected]:bg-accent/30';
export const CELL = 'px-3 py-2 align-middle';
export const LINK = cn('text-primary text-sm font-medium whitespace-nowrap underline underline-offset-4', hitAreaClass);

/** Indentation: 22 px a level, 14 px on a phone, with a hairline guide under each level. */
export const indent = (depth: number): CSSProperties => ({ '--depth': depth }) as CSSProperties;
export const INDENT = 'pl-[calc(var(--depth)*22px+0.75rem)] max-sm:pl-[calc(var(--depth)*14px+0.75rem)]';

/** The letters of `text` that match the search, tinted. */
export function Highlight({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="bg-accent text-foreground rounded-sm" data-testid="search-hit">
        {text.slice(at, at + query.length)}
      </mark>
      {text.slice(at + query.length)}
    </>
  );
}

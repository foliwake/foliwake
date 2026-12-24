// A page row of the Pages list: the checkbox, the proof mark, the title with its path, the source and the
// review links. Below 600 px the name has the whole first line; mark and links go to the second.
import type { PageAnswer } from '../../api/pages-types';
import { PageMark, markOf } from './PageMark';
import { CELL, type Columns, Highlight, INDENT, LINK, ROW, type RowProps, indent } from './row-parts';

import { ICON } from '@/components/icons';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';

function ReviewLinks({ page, name }: { page: PageAnswer; name: string }) {
  const of = page.shared ? ` with ${name}` : ` of ${name}`;
  return (
    <span className="flex items-center justify-end gap-4">
      {page.links.preview ? (
        <a
          className={LINK}
          href={page.links.preview}
          target="_blank"
          rel="noopener noreferrer"
          tabIndex={-1}
          data-link="preview"
        >
          Preview<span className="sr-only">{of}</span>
        </a>
      ) : null}
      {page.links.live ? (
        <a
          className={LINK}
          href={page.links.live}
          target="_blank"
          rel="noopener noreferrer"
          tabIndex={-1}
          data-link="live"
        >
          Live<span className="sr-only">{of}</span>
        </a>
      ) : (
        <span className="text-muted-foreground text-sm" title="Not live yet" data-link="none">
          Live
        </span>
      )}
    </span>
  );
}

/** Below 600 px the row wraps: the name takes the first line; mark and links the second. */
const ROW_PHONE = 'max-sm:flex max-sm:w-full max-sm:flex-wrap max-sm:items-center';
const NAME_PHONE = 'max-sm:order-1 max-sm:min-w-0 max-sm:flex-1 max-sm:basis-[calc(100%-3rem)]';

/** What a page row shows after its title: the full path, or in the tree its last segment. */
function pathTail(page: PageAnswer, inTree: boolean, top: boolean): string {
  if (!inTree || top || page.path === page.folder) return page.path;
  return page.path.slice(page.path.lastIndexOf('/') + 1);
}

/** The tick of a page row: for publishing, or for the storage graph (PagesSheet.tsx). */
export interface RowPick {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}

export interface PageRowViewProps {
  page: PageAnswer;
  depth: number;
  top: boolean;
  inTree: boolean;
  columns: Columns;
  /** The row's tick; null: none is offered (nothing to publish on it). */
  pick: RowPick | null;
  /** An edit waits in the source for this page (the pending check). */
  pending: boolean;
  sourceName: string | null;
  query: string;
  onOpen: () => void;
  row: RowProps;
}

export function PageRowView(props: PageRowViewProps) {
  const { page, columns, query } = props;
  const name = page.title ?? page.path;
  const kind = markOf(page, props.pending);
  const tipId = `tip-${props.row['data-tree-key']}`;
  const mark = kind ? <PageMark kind={kind} livePath={page.livePath} tipId={tipId} /> : null;
  return (
    <tr
      {...props.row}
      className={cn(ROW, ROW_PHONE)}
      data-page={page.id}
      data-path={page.path}
      data-status={page.status}
      data-selected={props.pick?.checked || undefined}
      aria-describedby={kind ? tipId : undefined}
    >
      {columns.pick ? (
        <td className={cn(CELL, 'w-10 pl-4')}>
          {props.pick ? (
            <Checkbox
              tabIndex={-1}
              aria-label={props.pick.label}
              checked={props.pick.checked}
              disabled={props.pick.disabled}
              onChange={(e) => props.pick?.onChange(e.target.checked)}
            />
          ) : null}
        </td>
      ) : null}
      {columns.mark ? <td className={cn(CELL, 'w-28 max-sm:order-2 max-sm:pt-0 max-sm:pl-12')}>{mark}</td> : null}
      <td className={cn(CELL, NAME_PHONE, props.inTree && INDENT)} style={indent(props.depth)}>
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <button
            type="button"
            tabIndex={-1}
            className="hover:text-primary cursor-pointer text-left font-medium wrap-anywhere"
            data-open-page={page.id}
            aria-haspopup="dialog"
            onClick={props.onOpen}
          >
            <Highlight text={name} query={query} />
          </button>
          {page.shared ? (
            <span
              className="text-muted-foreground inline-flex items-center gap-1 rounded-sm border px-1.5 text-xs"
              data-testid="row-shared"
            >
              <ICON.shared className="size-3" aria-hidden="true" />
              on every page
            </span>
          ) : (
            <span className="text-muted-foreground font-mono text-xs wrap-anywhere" title={page.path}>
              <Highlight text={pathTail(page, props.inTree, props.top)} query={query} />
            </span>
          )}
        </span>
      </td>
      {columns.source ? (
        <td className={cn(CELL, 'text-muted-foreground hidden text-sm md:table-cell')}>{props.sourceName}</td>
      ) : null}
      <td className={cn(CELL, 'w-36 pr-4 max-sm:order-3 max-sm:ml-auto max-sm:pt-0')}>
        <ReviewLinks page={page} name={name} />
      </td>
    </tr>
  );
}

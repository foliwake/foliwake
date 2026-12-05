// Pages › the page list: one row per page of the preview (or of live), a checkbox for each publishable
// page, the status against live, its source and the review links built by the server.
import { useEffect, useRef, type CSSProperties, type HTMLAttributes } from 'react';

import type { PendingChange, ReleasePage } from '../../api/types';
import { whenPrepared } from '../shared';
import { STATUS, pageName, sharedLabel } from './status';

import { ICON, PAGE_STATE_ICON, pendingIcon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { hitAreaClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const link = cn(
  'text-primary inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap',
  'underline-offset-4 hover:underline',
  hitAreaClass,
);

/** The header checkbox: selects every selectable page the filters show; mixed when only some of them are selected. */
function SelectShown({ state, onChange }: { state: 'none' | 'some' | 'all'; onChange: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'some';
  }, [state]);
  return <Checkbox ref={ref} aria-label="Select all listed pages" checked={state === 'all'} onChange={onChange} data-testid="select-shown" />;
}

/** «newer in Drive · 14:21 · Anna» (row.pending): the page's file changed in the source after this preview. Plain text. */
export function pendingText(change: PendingChange, sourceShort: string): string {
  const when = change.modifiedAt ? whenPrepared(change.modifiedAt).replace(/^today at /, '') : null;
  const what = change.kind === 'removed' ? `removed in ${sourceShort}` : `newer in ${sourceShort}`;
  return [what, when, change.modifiedBy?.name].filter(Boolean).join(' · ');
}

/** In the Tree view (PageTree.tsx): the row's treegrid attributes (aria-level, roving tabindex, keys) and the page cell's indent. */
export interface TreeRowProps {
  row: HTMLAttributes<HTMLTableRowElement> & { 'aria-level': number; 'aria-posinset': number; 'aria-setsize': number; 'data-tree-key': string };
  indent: CSSProperties;
  /** The row's name in the tree: the last path segment (the title becomes a tooltip). */
  label: string;
}

export function PageRow({ page, sourceName, checked, onChange, onOpen, onPreview, pending, sourceShort, tree }: { page: ReleasePage; sourceName: string | null; checked: boolean; onChange: (on: boolean) => void; onOpen: () => void; onPreview?: () => void; pending: PendingChange | null; sourceShort: string; tree?: TreeRowProps }) {
  const status = STATUS[page.state];
  const StateIcon = PAGE_STATE_ICON[page.state];
  const PendingIcon = pending ? pendingIcon(pending.kind) : null;
  const name = pageName(page);
  return (
    <TableRow
      data-page={page.pageId}
      data-path={page.path}
      data-status={page.state}
      data-selected={checked || undefined}
      data-state={checked ? 'selected' : undefined}
      {...(tree ? { ...tree.row, className: 'focus-visible:ring-ring/50 outline-none focus-visible:ring-2' } : {})}
    >
      <TableCell className="w-10 pl-4">{page.selectable ? <Checkbox aria-label={`Select ${name}`} checked={checked} onChange={(e) => onChange(e.target.checked)} /> : null}</TableCell>
      <TableCell className={tree ? 'min-w-40' : 'min-w-0'} style={tree?.indent}>
        {tree ? (
          // Tree: the last path segment only; the title is the tooltip (and is spoken with the name).
          <span className="flex items-start gap-1.5">
            <ICON.pages className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span className="grid min-w-0">
              <button
                type="button"
                className="hover:text-primary cursor-pointer text-left font-mono text-sm font-medium wrap-anywhere"
                data-open-page={page.pageId}
                aria-haspopup="dialog"
                aria-label={`${tree.label} — ${name}`}
                title={`${name} · ${page.path}`}
                onClick={onOpen}
              >
                {tree.label}
              </button>
              {page.state === 'moved' && page.livePath ? (
                <span className="text-muted-foreground block font-mono text-xs break-all">
                  from <span data-old-path>{page.livePath}</span>
                </span>
              ) : null}
            </span>
          </span>
        ) : (
          <>
            <button type="button" className="hover:text-primary cursor-pointer text-left font-medium" data-open-page={page.pageId} aria-haspopup="dialog" onClick={onOpen}>
              {name}
            </button>
            <span className="text-muted-foreground block font-mono text-xs break-all">
              {page.state === 'moved' && page.livePath ? (
                <>
                  <span data-old-path>{page.livePath}</span> →{' '}
                </>
              ) : null}
              <span>{page.path}</span>
            </span>
          </>
        )}
        {page.problem ? (
          <small className="text-destructive block text-xs" data-testid="page-problem">
            {page.problem}
          </small>
        ) : null}
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-1">
          <Badge variant={status.kind}>
            <StateIcon aria-hidden="true" />
            {status.label}
          </Badge>
          <SharedBadge page={page} />
          {pending ? (
            <Badge variant="info" className="max-w-56 shrink whitespace-normal text-left" data-testid="row-pending" title={pendingText(pending, sourceShort)}>
              {PendingIcon ? <PendingIcon aria-hidden="true" /> : null}
              {pendingText(pending, sourceShort)}
            </Badge>
          ) : null}
        </div>
      </TableCell>
      <TableCell className="text-muted-foreground hidden md:table-cell">{sourceName}</TableCell>
      <TableCell className="pr-4">
        <div className="flex flex-col items-end gap-2 sm:flex-row sm:justify-end sm:gap-3 pointer-coarse:gap-4">
          <PreviewThisPage page={page} name={name} onPreview={onPreview} />
          <ReviewLink page={page} name={name} channel="preview" />
          <ReviewLink page={page} name={name} channel="live" />
        </div>
      </TableCell>
    </TableRow>
  );
}

/** «Update this page»: fetches this page alone and updates its preview (preview-page.ts); not without a source. */
function PreviewThisPage({ page, name, onPreview }: { page: ReleasePage; name: string; onPreview?: (() => void) | undefined }) {
  if (!onPreview || !page.source) return null;
  return (
    <button type="button" className={cn(link, 'sm:mr-1 sm:border-r sm:pr-4')} onClick={onPreview} data-action="preview-page">
      <ICON.take className="size-3.5 shrink-0" aria-hidden="true" />
      Update this page
      <span className="sr-only"> {name}</span>
    </button>
  );
}

/** «Header — on every page»: the page is a shared part of the site, not a page of its own. */
function SharedBadge({ page }: { page: ReleasePage }) {
  const label = sharedLabel(page);
  if (!label) return null;
  return (
    <Badge variant="neutral" data-testid="row-shared">
      <ICON.shared aria-hidden="true" />
      {label}
    </Badge>
  );
}

/** The text of a review link: a shared part has no address of its own, so it opens a page that shows it. */
export function reviewLinkText(page: ReleasePage, channel: 'preview' | 'live'): string {
  if (page.shared) return channel === 'preview' ? 'How it looks on a page' : 'How it looks on live';
  const moved = page.state === 'moved' ? (channel === 'preview' ? ' (new)' : ' (old)') : '';
  return `Open ${channel}${moved}`;
}

/** A row's link to the page in the preview or on live, built by the server; nothing when there is none. */
function ReviewLink({ page, name, channel }: { page: ReleasePage; name: string; channel: 'preview' | 'live' }) {
  const href = page.links[channel];
  if (!href) return null;
  return (
    <a className={link} href={href} target="_blank" rel="noopener noreferrer" data-link={channel}>
      {reviewLinkText(page, channel)}
      <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="sr-only">{page.shared ? ` with ${name}` : ` of ${name}`}</span>
    </a>
  );
}

export function PageTable({
  pages,
  selectAll,
  onSelectAll,
  sourceName,
  isSelected,
  onToggle,
  onOpen,
  onPreview,
  pending,
  sourceShort,
}: {
  pages: ReleasePage[];
  selectAll: 'none' | 'some' | 'all';
  onSelectAll: () => void;
  sourceName: (id: string) => string;
  isSelected: (id: string) => boolean;
  onToggle: (id: string, on: boolean) => void;
  onOpen: (id: string) => void;
  /** «Update this page» of a row. */
  onPreview?: (page: ReleasePage) => void;
  /** Page ID → its edit waiting in the source (row.pending). */
  pending: ReadonlyMap<string, PendingChange>;
  sourceShort: string;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className="w-10 pl-4">{pages.some((p) => p.selectable) ? <SelectShown state={selectAll} onChange={onSelectAll} /> : <span className="sr-only">Select</span>}</TableHead>
          <TableHead>Page</TableHead>
          <TableHead>Preview vs live</TableHead>
          <TableHead className="hidden md:table-cell">Source</TableHead>
          <TableHead className="pr-4">
            <span className="sr-only">Open</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {pages.map((page) => (
          <PageRow
            key={page.pageId}
            page={page}
            sourceName={page.source ? sourceName(page.source) : null}
            checked={isSelected(page.pageId)}
            onChange={(on) => onToggle(page.pageId, on)}
            onOpen={() => onOpen(page.pageId)}
            onPreview={onPreview ? () => onPreview(page) : undefined}
            pending={pending.get(page.pageId) ?? null}
            sourceShort={sourceShort}
          />
        ))}
      </TableBody>
    </Table>
  );
}

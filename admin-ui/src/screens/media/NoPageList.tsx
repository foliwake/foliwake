// The files on no page as a table or a grid, with the size and the time of their current version. Each one is a link to
// its details, as in the list of all files.
import { useEffect, useRef, useState } from 'react';

import type { NoPageRow } from '../../api/media-types';
import type { NoPageRoute } from '../../no-page-route';
import { mediaHash } from '../../routes';
import { formatBytes } from '../storage/summary-texts';
import { CELL, HEAD, LINK, WIDE_ONLY } from './ItemList';
import type { MediaView } from './MediaToolbar';
import { FileMark, Thumb } from './Thumb';
import { KINDS, isPicture, nounOf } from './file-kind';
import { folderOf, nameOf } from './path-name';

import { Button } from '@/components/ui/button';
import { when } from '@/lib/time';
import { cn } from '@/lib/utils';

interface ListProps {
  site: string;
  /** What the list is narrowed by, which the address of a file keeps. */
  route: NoPageRoute;
  items: readonly NoPageRow[];
}

/** The answer names the type of a file that is only downloaded; of any other, its kind. */
const typeOf = ({ kind, original }: NoPageRow): string => original?.toUpperCase() ?? KINDS[kind]?.[0] ?? kind;

const sizeAndTime = ({ current }: NoPageRow): string => `${formatBytes(current.bytes)} · ${when(current.at)}`;

function Face({ site, item, className }: { site: string; item: NoPageRow; className: string }) {
  if (isPicture(item))
    return <Thumb of={{ site, item: item.id, version: item.current.n }} alt="" className={className} />;
  const version = item.original === null ? null : { ext: '', original: item.original };
  return <FileMark version={version} className={className} />;
}

function NameCell({ site, route, item }: Omit<ListProps, 'items'> & { item: NoPageRow }) {
  const folder = folderOf(item.path);
  return (
    <a href={mediaHash(site, item.id, route)} className={cn(LINK, 'group flex min-w-0 items-center gap-3 rounded-md')}>
      <Face site={site} item={item} className="h-11 w-16 shrink-0 rounded-md max-md:h-14 max-md:w-20" />
      <span className="grid min-w-0">
        <span className="font-medium wrap-anywhere group-hover:underline">{nameOf(item.path)}</span>
        <span className="text-muted-foreground text-xs wrap-anywhere">
          {folder === '' ? '' : `${folder}/ · `}
          {typeOf(item)}
        </span>
        <span className="text-muted-foreground text-xs md:hidden">{sizeAndTime(item)}</span>
      </span>
    </a>
  );
}

function Table({ items, ...list }: ListProps) {
  return (
    <div className="bg-card overflow-hidden rounded-xl border">
      <table className="w-full text-sm">
        <thead className="border-b max-md:sr-only">
          <tr>
            <th className={HEAD}>{nounOf(items) === 'picture' ? 'Picture' : 'File'}</th>
            <th className={cn(HEAD, WIDE_ONLY, 'w-28 text-right')}>Size</th>
            <th className={cn(HEAD, WIDE_ONLY, 'w-44')}>Last version</th>
          </tr>
        </thead>
        <tbody className="[&_tr:last-child]:border-0">
          {items.map((item) => (
            <tr key={item.id} className="hover:bg-muted/50 border-b" data-item={item.path}>
              <td className={CELL}>
                <NameCell {...list} item={item} />
              </td>
              <td className={cn(CELL, WIDE_ONLY, 'text-right whitespace-nowrap tabular-nums')}>
                {formatBytes(item.current.bytes)}
              </td>
              <td className={cn(CELL, WIDE_ONLY, 'text-muted-foreground whitespace-nowrap')}>
                {when(item.current.at)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Grid({ site, route, items }: ListProps) {
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-3">
      {items.map((item) => (
        <li key={item.id} data-item={item.path}>
          <a
            href={mediaHash(site, item.id, route)}
            className={cn(LINK, 'bg-card hover:border-primary block h-full overflow-hidden rounded-xl border')}
          >
            <Face site={site} item={item} className="aspect-4/3 w-full" />
            <span className="grid gap-0.5 px-3 py-2">
              <span className="truncate text-sm font-medium" title={item.path}>
                {nameOf(item.path)}
              </span>
              <span className="text-muted-foreground truncate text-xs">{folderOf(item.path) || 'No folder'}</span>
              <span className="text-muted-foreground text-xs">{typeOf(item)}</span>
              <span className="text-muted-foreground text-xs">{sizeAndTime(item)}</span>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/** So many files are drawn at once: an answer can have thousands. */
const STEP = 50;

export function NoPageList({ view, items, ...list }: ListProps & { view: MediaView }) {
  const [most, setMost] = useState(STEP);
  const whole = useRef<HTMLDivElement>(null);
  const shown = items.slice(0, most);
  const added = shown.length - (most - STEP);
  // With the last files the button goes away: the focus goes to the first of them.
  useEffect(() => {
    if (most === STEP || document.activeElement !== document.body) return;
    whole.current?.querySelectorAll<HTMLElement>('[data-item] a')[most - STEP]?.focus();
  }, [most]);
  const Shape = view === 'table' ? Table : Grid;
  const amount = `${shown.length} of ${items.length.toLocaleString('en-US')}`;
  return (
    <div ref={whole} className="grid gap-3">
      <Shape {...list} items={shown} />
      <p role="status" className="sr-only" data-testid="media-added">
        {most === STEP ? '' : `${added} more files, ${amount}`}
      </p>
      {shown.length < items.length ? (
        <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-3 text-sm">
          <span>{amount}</span>
          <Button type="button" variant="outline" onClick={() => setMost(most + STEP)}>
            Show more
          </Button>
        </div>
      ) : null}
    </div>
  );
}

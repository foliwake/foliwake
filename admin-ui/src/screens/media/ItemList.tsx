// The pictures and files as a table or a grid. Each one is a link to its details (#/sites/<site>/media/<id>), so it
// opens by mouse, by keyboard and from a shared address.
import type { MediaRow } from '../../api/media-types';
import { siteHash } from '../../routes';
import { formatBytes } from '../storage/summary-texts';
import { FileMark, Thumb } from './Thumb';
import { altState, isAltMissing } from './alt-rows';
import { formatName, isPicture, nounOf } from './file-kind';
import { folderOf, nameOf } from './path-name';

import { Badge } from '@/components/ui/badge';
import { when } from '@/lib/time';
import { cn } from '@/lib/utils';

interface ListProps {
  site: string;
  items: readonly MediaRow[];
}

const pictureOf = (site: string, { id, current }: MediaRow) => ({ site, item: id, version: current.n });

const lacksAlt = (item: MediaRow): boolean => isPicture(item) && isAltMissing(item.alt);

function Face({ site, item, className }: { site: string; item: MediaRow; className: string }) {
  if (!isPicture(item)) return <FileMark version={item.current} className={className} />;
  return <Thumb of={pictureOf(site, item)} alt="" className={className} />;
}

export const LINK = 'outline-none focus-visible:ring-ring/50 focus-visible:ring-[3px]';
export const HEAD = 'text-muted-foreground h-10 px-3 text-left text-xs font-medium';
export const CELL = 'px-3 py-2 align-middle';
/** Below 768 px the name cell says the rest. */
export const WIDE_ONLY = 'max-md:hidden';

function AltBadge({ item }: { item: MediaRow }) {
  const { tone, label } = altState(item.alt);
  return <Badge variant={tone}>{label}</Badge>;
}

function NameCell({ site, item }: { site: string; item: MediaRow }) {
  const folder = folderOf(item.path);
  return (
    <a href={siteHash(site, 'media', item.id)} className={cn(LINK, 'group flex min-w-0 items-center gap-3 rounded-md')}>
      <Face site={site} item={item} className="h-11 w-16 shrink-0 rounded-md max-md:h-14 max-md:w-20" />
      <span className="grid min-w-0">
        <span className="font-medium wrap-anywhere group-hover:underline">{nameOf(item.path)}</span>
        <span className="text-muted-foreground text-xs wrap-anywhere">
          {folder === '' ? '' : `${folder}/ · `}
          {formatName(item.current)}
        </span>
        <span className="mt-1 md:hidden">{lacksAlt(item) ? <Badge variant="warning">No alt text</Badge> : null}</span>
      </span>
    </a>
  );
}

/** A list is of the catalog or of the trash, never of both. */
const isOfTrash = (items: readonly MediaRow[]): boolean => items.some(({ trashed }) => trashed !== null);

function Table({ site, items }: ListProps) {
  return (
    <div className="bg-card overflow-hidden rounded-xl border">
      <table className="w-full text-sm">
        <thead className="border-b max-md:sr-only">
          <tr>
            <th className={HEAD}>{nounOf(items) === 'picture' ? 'Picture' : 'File'}</th>
            <th className={cn(HEAD, WIDE_ONLY)}>Alt text</th>
            <th className={cn(HEAD, WIDE_ONLY, 'text-right')}>Version</th>
            <th className={cn(HEAD, WIDE_ONLY, 'text-right')}>Size</th>
            <th className={cn(HEAD, WIDE_ONLY)}>{isOfTrash(items) ? 'In the trash since' : 'Last version'}</th>
          </tr>
        </thead>
        <tbody className="[&_tr:last-child]:border-0">
          {items.map((item) => (
            <tr key={item.id} className="hover:bg-muted/50 border-b" data-item={item.path}>
              <td className={CELL}>
                <NameCell site={site} item={item} />
              </td>
              <td className={cn(CELL, WIDE_ONLY)}>{isPicture(item) ? <AltBadge item={item} /> : null}</td>
              <td className={cn(CELL, WIDE_ONLY, 'text-right tabular-nums')}>{item.current.n}</td>
              <td className={cn(CELL, WIDE_ONLY, 'text-right whitespace-nowrap tabular-nums')}>
                {formatBytes(item.current.bytes)}
              </td>
              <td className={cn(CELL, WIDE_ONLY, 'text-muted-foreground whitespace-nowrap')}>
                {when(item.trashed?.at ?? item.current.at)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Grid({ site, items }: ListProps) {
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-3">
      {items.map((item) => (
        <li key={item.id} data-item={item.path}>
          <a
            href={siteHash(site, 'media', item.id)}
            className={cn(LINK, 'bg-card hover:border-primary block h-full overflow-hidden rounded-xl border')}
          >
            <Face site={site} item={item} className="aspect-4/3 w-full" />
            <span className="grid gap-0.5 px-3 py-2">
              <span className="truncate text-sm font-medium" title={item.path}>
                {nameOf(item.path)}
              </span>
              <span className="text-muted-foreground truncate text-xs">{folderOf(item.path) || 'No folder'}</span>
              {lacksAlt(item) ? (
                <span className="mt-1">
                  <Badge variant="warning">No alt text</Badge>
                </span>
              ) : null}
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

export function ItemList({ view, ...list }: ListProps & { view: 'table' | 'grid' }) {
  return view === 'table' ? <Table {...list} /> : <Grid {...list} />;
}

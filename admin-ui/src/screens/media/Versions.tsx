// The versions of a picture, the newest first. Restoring an earlier one adds a version with its bytes: nothing is taken
// away, and the numbers go on.
import type { MediaItem, SizedVersion } from '../../api/media-types';
import { formatBytes } from '../storage/summary-texts';
import { Thumb } from './Thumb';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { when } from '@/lib/time';

/** "PNG · 1200 × 800 · 1.8 MB"; without the size in pixels when the storage has no record of it. */
export function factsOf({ ext, width, height, bytes }: SizedVersion): string {
  const pixels = width === null || height === null ? [] : [`${width} × ${height}`];
  return [ext.toUpperCase(), ...pixels, formatBytes(bytes)].join(' · ');
}

export const currentOf = (item: MediaItem): SizedVersion => item.versions.find(({ n }) => n === item.current)!;

export const nextNumber = ({ versions }: MediaItem): number => Math.max(...versions.map(({ n }) => n)) + 1;

interface VersionsProps {
  site: string;
  item: MediaItem;
  /** Asks to restore a version; null when the account may not change pictures. */
  onRestore: ((version: SizedVersion) => void) | null;
}

export function Versions({ site, item, onRestore }: VersionsProps) {
  const current = currentOf(item);
  const isShown = ({ sha256, ext }: SizedVersion) => sha256 === current.sha256 && ext === current.ext;
  return (
    <section className="grid gap-2" aria-labelledby="media-versions">
      <h3 id="media-versions" className="text-sm font-semibold">
        Versions
      </h3>
      <ul className="grid text-sm" data-testid="media-versions">
        {item.versions.toReversed().map((version) => (
          <li key={version.n} className="flex items-center gap-3 border-b py-2 last:border-0">
            <Thumb of={{ site, item: item.id, version: version.n }} alt="" className="h-11 w-16 shrink-0 rounded-md" />
            <span className="grid min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2 font-medium">
                Version {version.n}
                {version.n === item.current ? <Badge variant="good">Current</Badge> : null}
              </span>
              <span className="text-muted-foreground text-xs">
                {when(version.at)} · {factsOf(version)}
              </span>
            </span>
            {onRestore && !isShown(version) ? (
              <Button type="button" variant="outline" size="sm" onClick={() => onRestore(version)}>
                Restore<span className="sr-only"> version {version.n}</span>
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

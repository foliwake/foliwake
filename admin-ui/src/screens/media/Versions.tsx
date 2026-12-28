// The versions of a picture, the newest first. Restoring an earlier one adds a version with its bytes: nothing is taken
// away, and the numbers go on.
import type { ChannelUses, MediaItem, MediaUses, SizedVersion } from '../../api/media-types';
import { formatBytes } from '../storage/summary-texts';
import { DownloadButton, DownloadProblem, useDownload } from './DownloadOriginal';
import { formatName, isTooLargeToDownload } from './file-kind';
import { Viewed } from './viewers/Viewed';
import { viewerOf } from './viewers/registry';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { when } from '@/lib/time';
import { cn } from '@/lib/utils';

/** "PNG · 1200 × 800 · 1.8 MB"; without the size in pixels when the storage has no record of it. */
export function factsOf(version: SizedVersion): string {
  const { width, height, bytes } = version;
  const pixels = width === null || height === null ? [] : [`${width} × ${height}`];
  return [formatName(version), ...pixels, formatBytes(bytes)].join(' · ');
}

export const currentOf = (item: MediaItem): SizedVersion => item.versions.find(({ n }) => n === item.current)!;

export const nextNumber = ({ versions }: MediaItem): number => Math.max(...versions.map(({ n }) => n)) + 1;

interface VersionsProps {
  site: string;
  item: MediaItem;
  /** The pages that show it; null while they are not known. */
  uses: MediaUses | null;
  /** Opens the picture viewer with a version. */
  onLook: (n: number) => void;
  /** Asks to restore a version; null when the account may not change pictures. */
  onRestore: ((version: SizedVersion) => void) | null;
}

const isShownOn = (channel: ChannelUses | null | undefined, n: number): boolean =>
  channel?.versions.some((version) => version.n === n) ?? false;

/** Which version is where: the current one of the catalog is not yet the one visitors see. */
function Places({ n, current, uses }: { n: number; current: number; uses: MediaUses | null }) {
  return (
    <>
      {n === current ? <Badge variant="good">Current in the catalog</Badge> : null}
      {isShownOn(uses?.live, n) ? <Badge variant="neutral">On the live site</Badge> : null}
      {isShownOn(uses?.preview, n) ? <Badge variant="neutral">In the preview</Badge> : null}
    </>
  );
}

const ROW = 'flex items-center gap-3 border-b py-2 last:border-0 max-sm:flex-wrap';

export function Versions({ site, item, uses, onLook, onRestore }: VersionsProps) {
  const current = currentOf(item);
  const download = useDownload(site);
  const isBelow = (version: SizedVersion) => viewerOf(item.kind, version).versionPlace === 'below';
  const viewed = (version: SizedVersion) => (
    <Viewed site={site} item={item} version={version} as="Version" onLook={onLook} />
  );
  const isShown = ({ sha256, ext }: SizedVersion) => sha256 === current.sha256 && ext === current.ext;
  return (
    <section className="grid gap-2" aria-labelledby="media-versions">
      <h3 id="media-versions" className="text-sm font-semibold">
        Versions
      </h3>
      <ul className="grid text-sm" data-testid="media-versions">
        {item.versions.toReversed().map((version) => (
          <li key={version.n} className={cn(ROW, isBelow(version) && 'flex-wrap')}>
            {isBelow(version) ? null : viewed(version)}
            <span className="grid min-w-0 flex-1 gap-0.5">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium">
                Version {version.n}
                <Places n={version.n} current={item.current} uses={uses} />
              </span>
              <span className="text-muted-foreground text-xs">
                {when(version.at)} · {factsOf(version)}
              </span>
            </span>
            <span className="flex items-center gap-1 max-sm:ml-auto">
              {onRestore && !isShown(version) ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="pointer-coarse:h-11"
                  onClick={() => onRestore(version)}
                >
                  Restore<span className="sr-only"> version {version.n}</span>
                </Button>
              ) : null}
              <DownloadButton
                download={download}
                item={item.id}
                version={version.n}
                isTooLarge={isTooLargeToDownload(version)}
              />
            </span>
            {isBelow(version) ? <div className="basis-full">{viewed(version)}</div> : null}
          </li>
        ))}
      </ul>
      <DownloadProblem download={download} />
    </section>
  );
}

// The versions of a picture, the newest first. Restoring an earlier one adds a version with its bytes: nothing is taken
// away, and the numbers go on.
import type { ChannelUses, MediaItem, MediaUses, SizedVersion } from '../../api/media-types';
import { formatBytes } from '../storage/summary-texts';
import { DownloadButton, DownloadProblem, useDownload } from './DownloadOriginal';
import { FileMark, Thumb } from './Thumb';
import { Player } from './Player';
import { formatName, isPicture, isRecording, isTooLargeToDownload } from './file-kind';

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

/** A picture that opens the viewer. */
export const LOOK_BUTTON =
  'focus-visible:ring-ring/50 block shrink-0 cursor-zoom-in rounded-md outline-none focus-visible:ring-[3px]';

interface VersionsProps {
  site: string;
  item: MediaItem;
  /** The pages that show it; null while they are not known. */
  uses: MediaUses | null;
  /** Opens the viewer with a version. */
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

function LookButton({ site, item, n, onLook }: Pick<VersionsProps, 'site' | 'item' | 'onLook'> & { n: number }) {
  return (
    <button type="button" className={LOOK_BUTTON} aria-label={`Look closely at version ${n}`} onClick={() => onLook(n)}>
      <Thumb of={{ site, item: item.id, version: n }} alt="" className="h-11 w-16 rounded-md" />
    </button>
  );
}

/** Before the words of a version: a small picture, or the type of a file. A recording has its player below them. */
function Sight({
  site,
  item,
  version,
  onLook,
}: Pick<VersionsProps, 'site' | 'item' | 'onLook'> & { version: SizedVersion }) {
  if (isPicture(item)) return <LookButton site={site} item={item} n={version.n} onLook={onLook} />;
  if (isRecording(item)) return null;
  return <FileMark version={version} className="h-11 w-16 shrink-0 rounded-md" />;
}

const ROW = 'flex items-center gap-3 border-b py-2 last:border-0 max-sm:flex-wrap';

export function Versions({ site, item, uses, onLook, onRestore }: VersionsProps) {
  const current = currentOf(item);
  const download = useDownload(site);
  const isShown = ({ sha256, ext }: SizedVersion) => sha256 === current.sha256 && ext === current.ext;
  return (
    <section className="grid gap-2" aria-labelledby="media-versions">
      <h3 id="media-versions" className="text-sm font-semibold">
        Versions
      </h3>
      <ul className="grid text-sm" data-testid="media-versions">
        {item.versions.toReversed().map((version) => (
          <li key={version.n} className={cn(ROW, isRecording(item) && 'flex-wrap')}>
            <Sight site={site} item={item} version={version} onLook={onLook} />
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
            {isRecording(item) ? (
              <Player of={{ site, item: item.id, version: version.n }} title={item.title} className="basis-full" />
            ) : null}
          </li>
        ))}
      </ul>
      <DownloadProblem download={download} />
    </section>
  );
}

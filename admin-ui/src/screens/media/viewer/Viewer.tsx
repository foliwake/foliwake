// A picture over the whole window, large enough to judge its fine lines: whole or in its real size, one version or two
// side by side, and the next picture of the list. It only shows; what changes a picture is in its details.
import { X } from 'lucide-react';
import { useEffect, useRef, type KeyboardEvent } from 'react';

import type { CoreClient } from '../../../api/core';
import type { MediaItem, SizedVersion } from '../../../api/media-types';
import { DownloadButton, DownloadProblem, useDownload } from '../DownloadOriginal';
import { factsOf } from '../Versions';
import { spokenAlt } from '../alt-rows';
import { Stage } from './Stage';
import { CompareButton, Steps, Turns, VersionSelect, Zoom } from './ViewerBar';
import type { Listing } from './use-shown';
import { useSettled, useViewer } from './use-viewer';
import { onViewerKey } from './use-viewer-keys';
import { isFit, percentOf } from './view-math';
import { isReduced, reducedText, shownAs, spokenState } from './viewer-words';

import { useModal } from '@/components/drawer';
import { Button } from '@/components/ui/button';
import { trapTab } from '@/lib/focus-trap';
import { cn } from '@/lib/utils';

const DIALOG = cn(
  'bg-background text-foreground fixed inset-0 m-0 h-dvh max-h-dvh w-full max-w-none border-0 p-0 outline-none',
  'open:flex open:flex-col',
);
const HEAD = 'bg-card flex items-center gap-3 border-b px-4 py-2 max-sm:gap-2 max-sm:px-3';
const FOOT = cn(
  'bg-card flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-t px-4 py-2 max-md:justify-center',
  'max-sm:px-2 max-sm:pb-[calc(0.5rem+env(safe-area-inset-bottom))]',
);
const KEYS = '← → pictures · ↑ ↓ versions · + − zoom · 0 fit · 1 pixel for pixel · Shift and arrows move';

type Viewing = ReturnType<typeof useViewer>;

const versionIn = (item: MediaItem | null, n: number): SizedVersion | null =>
  item?.versions.find((version) => version.n === n) ?? null;

interface HeadProps {
  viewing: Viewing;
  title: string;
  site: string;
  onClose: () => void;
}

function Head({ viewing, title, site, onClose }: HeadProps) {
  const { id, item, main } = viewing;
  const { n } = main;
  const version = versionIn(item, n);
  const download = useDownload(site);
  return (
    <header className={cn(HEAD, 'flex-wrap')}>
      <div className="grid min-w-0 flex-1">
        <h2 className="truncate font-semibold">{title}</h2>
        <p className="text-muted-foreground text-xs">
          {version ? `Version ${n} · ${factsOf(version)} · ${shownAs(version)}` : 'Reading its versions…'}
        </p>
      </div>
      {version && item ? <DownloadButton download={download} item={item.id} version={n} isWide /> : null}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="pointer-coarse:size-11"
        aria-label="Close"
        data-close
        onClick={onClose}
      >
        <X aria-hidden="true" />
      </Button>
      <DownloadProblem download={download} of={{ item: id, version: n }} />
    </header>
  );
}

function Panes({ viewing, alt }: { viewing: Viewing; alt: string }) {
  const { item, panes, view, setView, setStage, pick } = viewing;
  const isPair = panes.length > 1;
  return (
    <div className="flex min-h-0 flex-1 divide-x">
      {panes.map(({ n, copy, frame }, index) => (
        <figure key={index} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <Stage
            copy={copy}
            frame={frame}
            alt={isPair ? `${alt} (version ${n})` : alt}
            view={view}
            onSize={setStage}
            onView={setView}
          />
          {item && isPair ? (
            <figcaption className="bg-card flex items-center justify-center gap-3 border-t py-1.5">
              <VersionSelect
                item={item}
                label={index === 0 ? 'Version on the left' : 'Version on the right'}
                n={n}
                onPick={(to) => pick(index, to)}
              />
              <span className="text-muted-foreground text-xs tabular-nums" data-testid="pane-zoom">
                {frame ? `${percentOf(view, frame)}%` : ''}
              </span>
            </figcaption>
          ) : null}
        </figure>
      ))}
    </div>
  );
}

/** What is not as it seems: a copy smaller than the original, versions that could not be read. */
function Notes({ viewing: { item, panes, failure } }: { viewing: Viewing }) {
  const reduced = panes.map(({ n, copy }) => {
    const version = versionIn(item, n);
    return version && copy.kind === 'ready' ? reducedText(version, copy) : null;
  });
  const texts = reduced.filter((text) => text !== null);
  if (texts.length === 0 && failure === null) return null;
  return (
    <div className="bg-card grid gap-1 border-t px-4 py-2 text-center text-xs" data-testid="viewer-notes">
      {texts.map((text) => (
        <p key={text}>{text}</p>
      ))}
      {failure ? <p role="alert">The versions could not be read: {failure.message}</p> : null}
    </div>
  );
}

function Foot({ viewing, total }: { viewing: Viewing; total: number }) {
  const { item, pair, isNarrow, place, actions, main, view, compare, choose } = viewing;
  const { n, copy, frame } = main;
  const version = versionIn(item, n);
  return (
    <footer className={FOOT}>
      <Steps place={place} total={total} previous={actions.previous} next={actions.next} />
      {item && item.versions.length > 1 ? (
        <div className="flex items-center gap-2">
          {pair && isNarrow ? <Turns pair={pair} n={n} onTurn={choose} /> : null}
          {pair ? null : <VersionSelect item={item} label="Version" n={n} onPick={choose} />}
          <CompareButton isOn={pair !== null} onClick={compare} />
        </div>
      ) : null}
      <Zoom
        n={n}
        percent={frame && percentOf(view, frame)}
        isFit={frame === null || isFit(view, frame)}
        isReduced={copy.kind === 'ready' && version !== null && isReduced(version, copy)}
        onStep={actions.zoom}
        onFit={actions.fit}
        onReal={actions.real}
      />
      <p className="text-muted-foreground w-full text-center text-xs max-md:hidden pointer-coarse:hidden">{KEYS}</p>
    </footer>
  );
}

interface ViewerProps {
  core: CoreClient;
  site: string;
  /** The picture and the version it begins with. */
  start: { item: MediaItem; n: number };
  listing: Listing;
  /** Tells the picture it ended with. */
  onClose: (id: string) => void;
}

export function Viewer({ core, site, start, listing, onClose }: ViewerProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useModal(ref, undefined);
  const viewing = useViewer(core, site, start, listing);
  const { id, item, row, panes, main, view, place, failure, actions } = viewing;
  const title = item?.title ?? row?.title ?? 'Picture';
  const alt = item ? spokenAlt(item.alt, item.title) : title;
  const state = {
    title,
    versions: panes.map(({ n }) => n),
    percent: main.frame && percentOf(view, main.frame),
    isFit: main.frame !== null && isFit(view, main.frame),
    hasFailed: failure !== null || panes.some(({ copy }) => copy.kind === 'failed'),
    place,
    total: listing.total,
  };
  const said = useSettled(spokenState(state));
  const close = () => onClose(id);
  // A button that had the focus can go with the picture it was about; without a focus inside, no key would arrive.
  useEffect(() => {
    if (!ref.current?.contains(document.activeElement))
      ref.current?.querySelector<HTMLElement>('[data-close]')?.focus();
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    trapTab(event, ref.current);
    onViewerKey(event, actions);
  };
  return (
    <dialog
      ref={ref}
      // A click on the picture puts the focus here, so the keys go on working.
      tabIndex={-1}
      className={DIALOG}
      aria-label={`${title}, looked at closely`}
      data-testid="media-viewer"
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <Head viewing={viewing} title={title} site={site} onClose={close} />
      <Panes viewing={viewing} alt={alt} />
      <Notes viewing={viewing} />
      <Foot viewing={viewing} total={listing.total} />
      <p role="status" className="sr-only" data-testid="viewer-said">
        {said}
      </p>
    </dialog>
  );
}

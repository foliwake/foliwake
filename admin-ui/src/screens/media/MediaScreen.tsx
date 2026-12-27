// Media: the pictures of a site by name (docs/contracts/media-catalog.md). Folders on the left, a table or a grid of
// pictures, details in a drawer, the upload, and the trash below the folders. An organisation library
// is not there yet, and nothing here pretends otherwise.
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';

import { CoreClient } from '../../api/core';
import type { MediaList, MediaOrder } from '../../api/media-types';
import { useApp } from '../../app-context';
import { siteHash } from '../../routes';
import { PhoneActionBar } from '../../shell/ActionBar';
import { plural } from '../shared';
import { FolderTree } from './FolderTree';
import { ItemDrawer } from './ItemDrawer';
import { ItemList } from './ItemList';
import { LoadingPictures, MediaFailed, NoPictures, NothingFits, emptyText } from './MediaStates';
import { type MediaView, MediaToolbar } from './MediaToolbar';
import { UploadDialog } from './UploadDialog';
import { useFolders } from './use-folders';
import { useIgnoredDrops } from './use-file-drag';
import type { Failure } from './use-answer';
import {
  type MediaFilter,
  NO_FILTER,
  isWhole,
  useMayWrite,
  useMediaList,
  useMediaTags,
  useTrashCount,
} from './use-media';

import { Drawer } from '@/components/drawer';
import { ICON } from '@/components/icons';
import { PageHeader } from '@/components/page-header';
import { Button } from '@/components/ui/button';
import { linkClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

function UploadButton({ onClick, wide = false }: { onClick: () => void; wide?: boolean }) {
  return (
    <Button type="button" className={wide ? 'h-11 w-full' : 'max-md:hidden'} onClick={onClick}>
      <ICON.publish aria-hidden="true" />
      Upload pictures
    </Button>
  );
}

const DESCRIPTION =
  'Pictures by name, with every version. A page shows one by its reference; the originals are private.';

function Actions({ site, onUpload }: { site: string; onUpload: (() => void) | null }) {
  return (
    <>
      <a className={cn(linkClass, 'text-sm')} href={siteHash(site, 'settings', 'images')}>
        Image sizes: Settings › Images
      </a>
      {onUpload ? <UploadButton onClick={onUpload} /> : null}
    </>
  );
}

interface ResultsProps {
  site: string;
  /** Null while there is none for the catalog, or the trash, that is asked for. */
  list: MediaList | null;
  /** The filter the list answers; null while another one is asked for, which the list says nothing of. */
  answers: MediaFilter | null;
  failure: Failure | null;
  view: MediaView;
  isLoading: boolean;
  onMore: () => void;
  onClear: () => void;
  onRetry: () => void;
}

const countText = (list: MediaList): string =>
  list.items.length === list.total
    ? plural(list.total, 'picture')
    : `${list.items.length} of ${plural(list.total, 'picture')}`;

function Results({ site, list, answers, failure, view, isLoading, onMore, onClear, onRetry }: ResultsProps) {
  if (list === null) return failure ? <MediaFailed failure={failure} onRetry={onRetry} /> : <LoadingPictures />;
  if (list.total === 0) {
    if (answers !== null) return <NothingFits filter={answers} onClear={onClear} />;
    return isLoading ? <p className="text-muted-foreground text-sm">Looking for pictures…</p> : null;
  }
  return (
    <div className="grid gap-3" aria-busy={isLoading} data-testid="media-results">
      <ItemList view={view} site={site} items={list.items} />
      <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-3 text-sm">
        <span>{countText(list)}</span>
        {list.cursor ? (
          <Button type="button" variant="outline" disabled={isLoading} onClick={onMore}>
            {isLoading ? 'Loading…' : 'Show more'}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** Pictures on the screen that may be out of date, because reading them again failed. */
function StaleNote({ failure, onRetry }: { failure: Failure; onRetry: () => void }) {
  return (
    <p role="alert" className="text-warning text-sm" data-testid="media-stale">
      The list could not be read again: {failure.message}{' '}
      <button type="button" className={textButtonClass} onClick={onRetry}>
        Try again
      </button>
    </p>
  );
}

/** Files dropped anywhere on the screen open the upload with them. */
function dropProps(onFiles: ((files: File[]) => void) | null) {
  if (onFiles === null) return {};
  const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');
  return {
    onDragOver: (event: DragEvent) => {
      if (hasFiles(event)) event.preventDefault();
    },
    onDrop: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      onFiles([...event.dataTransfer.files]);
    },
  };
}

/**
 * Where the focus goes when the details close and the row they were opened from is not in the list any more, which can
 * also be told only by the next answer: to the results.
 */
function useFocusBack(open: string | null, list: MediaList | null) {
  const results = useRef<HTMLDivElement>(null);
  const isBack = useRef(false);
  useEffect(() => {
    if (open !== null) return void (isBack.current = true);
    if (!isBack.current || document.activeElement !== document.body) return;
    isBack.current = false;
    results.current?.focus({ preventScroll: true });
  }, [open, list]);
  return results;
}

/**
 * Whether the catalog has no picture outside the trash, whatever the filter shows; null until a list tells. A list of
 * the trash says nothing of it.
 */
function useIsEmpty(list: MediaList | null, answered: MediaFilter | null): boolean | null {
  const [known, setKnown] = useState<boolean | null>(null);
  const tells = list !== null && answered !== null && !answered.isTrash && (isWhole(answered) || list.total > 0);
  const told = tells ? list.total === 0 : null;
  useEffect(() => {
    if (told !== null) setKnown(told);
  }, [told]);
  return told ?? known;
}

/** What a screen reader hears of the results. */
function saidOf(list: MediaList | null, answered: MediaFilter | null): string {
  if (list === null) return '';
  return list.total === 0 && answered ? emptyText(answered) : countText(list);
}

export function MediaScreen({ siteId: site, open }: { siteId: string; open: string | null }) {
  const { api, navigate } = useApp();
  const core = useMemo(() => new CoreClient(api), [api]);
  const [filter, setFilter] = useState<MediaFilter>(NO_FILTER);
  const [order, setOrder] = useState<MediaOrder>('path');
  const [view, setView] = useState<MediaView>('table');
  const [version, setVersion] = useState(0);
  const [upload, setUpload] = useState<File[] | null>(null);
  const [isPicking, setIsPicking] = useState(false);
  const { list, answered, failure, isLoading, refresh, more } = useMediaList(core, site, filter, order);
  const tags = useMediaTags(core, site, version);
  const folders = useFolders(core, site, version, filter.folder);
  const inTrash = useTrashCount(core, site, version);
  const mayWrite = useMayWrite(core, site) === true;
  const isEmpty = useIsEmpty(list, answered);
  const results = useFocusBack(open, list);
  useIgnoredDrops();

  const change = (next: Partial<MediaFilter>) => setFilter((now) => ({ ...now, ...next }));
  const changed = () => {
    setVersion((n) => n + 1);
    void refresh();
  };
  /** What failed with the list may have been the storage: a count of the trash that failed is asked for again too. */
  const retry = () => {
    void refresh();
    if (inTrash.failure) inTrash.ask();
  };
  const startUpload = mayWrite ? (files: File[] = []) => setUpload(files) : null;
  const show = (next: Partial<MediaFilter>) => {
    change(next);
    setIsPicking(false);
  };
  const tree = (
    <FolderTree
      folders={folders}
      current={filter.isTrash ? null : filter.folder}
      onPick={(folder) => show({ folder, isTrash: false })}
      inTrash={inTrash}
      onTrash={() => show({ ...NO_FILTER, isTrash: true })}
    />
  );
  // A site is new only when nothing is in its trash either, which is told by a count and never by a failed one.
  const mayBeNew = isEmpty === true && !filter.isTrash;
  const isNew = mayBeNew && inTrash.answer === 0;
  const isAsking = mayBeNew && inTrash.answer === null && inTrash.failure === null;
  const wasRead = answered !== null;
  const hasPictures = wasRead && !isNew && !isAsking;

  return (
    <div data-testid="media-screen" {...dropProps(startUpload && ((files) => upload === null && startUpload(files)))}>
      <PageHeader
        title="Media"
        description={DESCRIPTION}
        actions={<Actions site={site} onUpload={hasPictures && startUpload ? () => startUpload() : null} />}
      />
      {(!wasRead && failure === null) || isAsking ? <LoadingPictures /> : null}
      {!wasRead && failure ? <MediaFailed failure={failure} onRetry={retry} /> : null}
      {isNew ? <NoPictures onUpload={startUpload && (() => startUpload())} /> : null}
      {hasPictures ? (
        <div className="grid items-start gap-6 md:grid-cols-[13rem_minmax(0,1fr)]">
          <aside className="max-md:hidden">{tree}</aside>
          <div className="grid min-w-0 gap-4">
            <MediaToolbar
              filter={filter}
              setFilter={change}
              order={order}
              setOrder={setOrder}
              tags={tags}
              view={view}
              setView={setView}
              onFolders={() => setIsPicking(true)}
            />
            {failure && list !== null ? <StaleNote failure={failure} onRetry={retry} /> : null}
            <p role="status" className="sr-only" data-testid="media-said">
              {saidOf(list, answered)}
            </p>
            <div ref={results} tabIndex={-1} role="region" aria-label="Pictures" className="outline-none">
              <Results
                site={site}
                list={list}
                answers={answered === filter ? answered : null}
                view={view}
                failure={failure}
                isLoading={isLoading}
                onMore={more}
                onClear={() => setFilter(NO_FILTER)}
                onRetry={retry}
              />
            </div>
          </div>
        </div>
      ) : null}
      {startUpload && hasPictures ? (
        <PhoneActionBar>
          <UploadButton wide onClick={() => startUpload()} />
        </PhoneActionBar>
      ) : null}
      {isPicking ? (
        <Drawer title="Folders" onClose={() => setIsPicking(false)}>
          {tree}
        </Drawer>
      ) : null}
      {upload ? (
        <UploadDialog
          api={api}
          core={core}
          site={site}
          folder={filter.folder}
          isFirst={isNew}
          dropped={upload}
          onSaved={changed}
          onClose={() => setUpload(null)}
        />
      ) : null}
      {open ? (
        <ItemDrawer
          key={open}
          core={core}
          site={site}
          id={open}
          mayWrite={mayWrite}
          listing={{ items: list?.items ?? [], total: list?.total ?? 0, more: list?.cursor ? more : null }}
          onChanged={changed}
          onClose={() => navigate(siteHash(site, 'media'))}
        />
      ) : null}
    </div>
  );
}

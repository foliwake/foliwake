// Media: the pictures of a site by name (docs/contracts/media-catalog.md). Folders on the left, a table or a grid of
// pictures, details in a drawer, the upload, and the trash below the folders. An organisation library
// is not there yet, and nothing here pretends otherwise.
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';

import { CoreClient } from '../../api/core';
import type { MediaOrder } from '../../api/media-types';
import { useApp } from '../../app-context';
import type { NoPageRoute } from '../../no-page-route';
import { mediaHash, siteHash } from '../../routes';
import { PhoneActionBar } from '../../shell/ActionBar';
import { FolderTree } from './FolderTree';
import { ItemDrawer } from './ItemDrawer';
import { LoadingPictures, MediaFailed, NoPictures } from './MediaStates';
import { type MediaView, MediaToolbar } from './MediaToolbar';
import { NoPageResults, noPageSaid } from './NoPageResults';
import { Results, StaleNote, saidOf } from './Results';
import { UploadDialog } from './UploadDialog';
import { useFolders } from './use-folders';
import { useIgnoredDrops } from './use-file-drag';
import { filterOf, noPageListing, noPageOf, useNoPage, useNoPageAddress } from './use-no-page';
import { listingOf } from './viewer/use-shown';
import {
  type MediaFilter,
  NO_FILTER,
  isWhole,
  useMediaList,
  useMediaRights,
  useMediaTags,
  useTrashCount,
} from './use-media';

import { Drawer } from '@/components/drawer';
import { ICON } from '@/components/icons';
import { PageHeader } from '@/components/page-header';
import { Button } from '@/components/ui/button';
import { linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

function UploadButton({ onClick, wide = false }: { onClick: () => void; wide?: boolean }) {
  return (
    <Button type="button" className={wide ? 'h-11 w-full' : 'max-md:hidden'} onClick={onClick}>
      <ICON.publish aria-hidden="true" />
      Upload pictures
    </Button>
  );
}

const DESCRIPTION = 'The pictures, recordings, videos and other files of this site, by name and with every version.';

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
function useFocusBack(open: string | null, list: object | null) {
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

interface MediaScreenProps {
  siteId: string;
  /** The item whose details are open. */
  open: string | null;
  /** The files on no page, as the address asks for them. */
  noPage: NoPageRoute | null;
}

export function MediaScreen({ siteId: site, open, noPage }: MediaScreenProps) {
  const { api, navigate } = useApp();
  const core = useMemo(() => new CoreClient(api), [api]);
  const [filter, setFilter] = useState<MediaFilter>(() => filterOf(noPage));
  const [order, setOrder] = useState<MediaOrder>('path');
  const [view, setView] = useState<MediaView>('table');
  const [version, setVersion] = useState(0);
  const [upload, setUpload] = useState<File[] | null>(null);
  const [isPicking, setIsPicking] = useState(false);
  const { list, answered, failure, isLoading, refresh, more } = useMediaList(core, site, filter, order);
  const tags = useMediaTags(core, site, version);
  const folders = useFolders(core, site, version, filter.folder);
  const inTrash = useTrashCount(core, site, version);
  const { mayWrite, maySeePages, isAsking: isAskingRights } = useMediaRights(core, site);
  useNoPageAddress({ site, open, asked: noPage }, maySeePages, filter, setFilter);
  const isNoPage = filter.onNoPage;
  const onNoPage = useNoPage(core, site, filter, isNoPage && !isAskingRights && maySeePages !== false, version);
  const results = useFocusBack(open, isNoPage ? onNoPage.answer : list);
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
  // A site is new only when the list of its whole catalog, as it is now, and a count of its trash say so: a failure, an
  // answer of before or one to another question never does.
  const isWholeNow = failure === null && answered === filter && isWhole(filter);
  const mayBeNew = isWholeNow && list?.total === 0 && inTrash.failure === null && (inTrash.answer ?? 0) === 0;
  const isNew = mayBeNew && !isLoading && inTrash.answer === 0;
  const isAsking = mayBeNew && !isNew;
  const wasRead = answered !== null;
  /** How many files the selection has, on a page or not; null while that is not known. */
  const filesOf = failure === null && !isLoading && answered === filter ? (list?.total ?? null) : null;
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
              offersNoPage={maySeePages === true || isNoPage}
            />
            {failure && list !== null && !isNoPage ? <StaleNote failure={failure} onRetry={retry} /> : null}
            <p role="status" className="sr-only" data-testid="media-said">
              {isNoPage ? noPageSaid(onNoPage, filesOf, isWhole(filter)) : saidOf(list, answered)}
            </p>
            <div ref={results} tabIndex={-1} role="region" aria-label="Pictures" className="outline-none">
              {isNoPage ? (
                <NoPageResults
                  asked={onNoPage}
                  site={site}
                  filter={filter}
                  files={filesOf}
                  view={view}
                  onClear={() => setFilter(NO_FILTER)}
                />
              ) : (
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
              )}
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
          listing={isNoPage ? noPageListing(onNoPage.answer) : listingOf(list, more)}
          onChanged={changed}
          onClose={() => navigate(mediaHash(site, null, noPageOf(filter)))}
        />
      ) : null}
    </div>
  );
}

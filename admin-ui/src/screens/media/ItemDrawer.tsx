// One picture: how it looks, where it is, its words and its versions.
import { Maximize2 } from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { PictureOf } from '../../api/media-files';
import type { MediaItem, MediaUses, SizedVersion } from '../../api/media-types';
import { useApp } from '../../app-context';
import { siteHash } from '../../routes';
import { LeaveGuardContext, useLeaveQuestion } from '../../shell/leave-guard';
import { ItemActions, type ItemDialog } from './ItemActions';
import { type FormHolds, ItemForm } from './ItemForm';
import { MediaFailed } from './MediaStates';
import { MoveDialog } from './MoveDialog';
import { Above, DropZone, TooManyFiles, useOneFile } from './drop-replace';
import { ReplaceDialog } from './ReplaceDialog';
import { RestoreDialog } from './RestoreDialog';
import { FileMark, Thumb } from './Thumb';
import { InTrash, RestoreItemDialog, TrashDialog } from './TrashDialogs';
import { Uses } from './Uses';
import { LOOK_BUTTON, Versions, currentOf, factsOf, nextNumber } from './Versions';
import { altState, spokenAlt } from './alt-rows';
import { NOT_ON_PAGES, isPicture } from './file-kind';
import { type Failure, failureOf } from './use-answer';
import { useUses } from './use-uses';
import { Viewer } from './viewer/Viewer';
import type { Listing } from './viewer/use-shown';

import { CopyButton } from '@/components/copy-button';
import { Drawer } from '@/components/drawer';
import { Button } from '@/components/ui/button';
import { codeClass, monoClass, reviewListClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

interface ItemDrawerProps {
  core: CoreClient;
  site: string;
  id: string;
  mayWrite: boolean;
  /** The list it was opened from, which the viewer walks through. */
  listing: Listing;
  onChanged: () => void;
  onClose: () => void;
}

/** The picture the drawer shows; `show` takes the answer of a change, or reads it again. */
function useItem(core: CoreClient, site: string, id: string) {
  const [item, setItem] = useState<MediaItem | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const read = useCallback(async () => {
    try {
      setItem(await core.mediaItem(site, `~${id}`));
      setFailure(null);
    } catch (error) {
      setFailure(failureOf(error));
    }
  }, [core, site, id]);
  useEffect(() => {
    setItem(null);
    void read();
  }, [read]);
  const show = (saved: MediaItem | null) => (saved === null ? void read() : setItem(saved));
  return { item, failure, read, show };
}

/**
 * Reads the picture again when its pages were told for a later revision of it: one screen shows one picture. Not under an
 * open dialog, where a person decides about the picture they see.
 */
function useNewer(item: MediaItem | null, uses: MediaUses | null, isBusy: boolean, read: () => void) {
  const isOutdated = item !== null && uses !== null && uses.item === item.id && uses.rev > item.rev;
  const rev = uses?.rev;
  useEffect(() => {
    if (isOutdated && !isBusy) read();
  }, [isOutdated, isBusy, rev]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** The words of a picture for an account that may only look. */
function Words({ item }: { item: MediaItem }) {
  const texts = typeof item.alt === 'string' ? [['', item.alt]] : Object.entries(item.alt ?? {});
  return (
    <dl className={reviewListClass}>
      {isPicture(item) ? (
        <div>
          <dt>Alt text</dt>
          <dd className="grid gap-1">
            {texts.map(([language, text]) => (
              <span key={language}>{language ? `${language}: ${text}` : text}</span>
            ))}
            {texts.every(([, text]) => text === '') ? altState(item.alt).label : null}
          </dd>
        </div>
      ) : null}
      <div>
        <dt>Tags</dt>
        <dd>{item.tags.join(', ') || 'None'}</dd>
      </div>
    </dl>
  );
}

function Names({ item }: { item: MediaItem }) {
  // As a page names a picture: ![…](asset:…)
  const reference = isPicture(item) ? `asset:${item.path}` : null;
  return (
    <section className="grid gap-1.5 text-sm" aria-label="Reference">
      <div className="flex flex-wrap items-center gap-3">
        <code className={cn(codeClass, 'px-2 py-1')} data-testid="media-path">
          {reference ?? item.path}
        </code>
        {reference === null ? null : <CopyButton text={reference} label="reference" />}
      </div>
      {reference === null ? <p className="text-muted-foreground text-xs">{NOT_ON_PAGES}</p> : null}
      {item.aliases.length > 0 ? (
        <p className="text-muted-foreground text-xs">
          Former paths, which still name it:{' '}
          {item.aliases.map((alias) => (
            <code key={alias} className={cn(codeClass, 'mr-1')}>
              {alias}
            </code>
          ))}
        </p>
      ) : null}
    </section>
  );
}

interface LargePictureProps {
  picture: PictureOf;
  item: MediaItem;
  onLook: () => void;
}

/** The current picture, which opens the viewer. */
function LargePicture({ picture, item, onLook }: LargePictureProps) {
  return (
    <button
      type="button"
      className={cn(LOOK_BUTTON, 'relative rounded-lg')}
      aria-label={`Look closely: ${spokenAlt(item.alt, item.title)}`}
      data-testid="media-look"
      onClick={onLook}
    >
      <Thumb of={picture} profile="detail" alt="" className="h-64 w-full rounded-lg" />
      <span className="bg-card absolute right-2 bottom-2 flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
        <Maximize2 className="size-3.5" aria-hidden="true" />
        Look closely
      </span>
    </button>
  );
}

/** How the item looks, and what its current file is. */
function Face({ picture, item, onLook }: LargePictureProps) {
  const current = currentOf(item);
  const isShown = isPicture(item);
  return (
    <div className="grid gap-2">
      {isShown ? (
        <LargePicture picture={picture} item={item} onLook={onLook} />
      ) : (
        <FileMark version={current} className="h-24 w-full rounded-lg" />
      )}
      <p className="text-muted-foreground text-xs">
        {factsOf(current)}
        {isShown ? ' · private original' : null}
      </p>
    </div>
  );
}

function Technical({ item }: { item: MediaItem }) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-xs font-medium">Technical details</summary>
      <dl className={cn(reviewListClass, 'mt-2')}>
        <div>
          <dt>Item</dt>
          <dd className={monoClass}>{item.id}</dd>
        </div>
        <div>
          <dt>SHA-256</dt>
          <dd className={monoClass}>{currentOf(item).sha256}</dd>
        </div>
      </dl>
    </details>
  );
}

export function ItemDrawer({ core, site, id, mayWrite, listing, onChanged, onClose }: ItemDrawerProps) {
  const { api, navigate } = useApp();
  const { item, failure, read, show } = useItem(core, site, id);
  const [dialog, setDialog] = useState<ItemDialog | null>(null);
  /** The version the viewer was opened with. */
  const [looking, setLooking] = useState<number | null>(null);
  const [holds, setHolds] = useState<FormHolds>(null);
  /** Another number is another form: one that starts from the saved words. */
  const [form, setForm] = useState(0);
  const using = useUses(core, site, item);
  const isBusy = dialog !== null || looking !== null;
  useNewer(item, using.uses, isBusy, () => {
    void read();
    onChanged();
  });
  const where = useRef<HTMLDivElement>(null);
  const guard = useContext(LeaveGuardContext);
  const saved = (next: MediaItem | null) => {
    show(next);
    onChanged();
    // A new version is not on the site yet: what is left to do is said there.
    if (next !== null && next.current !== item?.current) where.current?.scrollIntoView({ block: 'nearest' });
  };
  const looked = (last: string) => {
    setLooking(null);
    if (last !== id) navigate(siteHash(site, 'media', last));
  };
  const close = () => guard.leave(onClose);
  const discard = () => setForm((n) => n + 1);
  /** The trash takes the form away: words that are typed in it are saved first, or left on purpose. */
  const ask = (next: ItemDialog) => {
    if (next.kind !== 'trash') return setDialog(next);
    guard.leave(() => {
      discard();
      // The details may be open for long: the question opens without the pages of then, and asks for those of now.
      using.read();
      setDialog(next);
    });
  };
  const replaceWith = (file: File | null) => setDialog({ kind: 'replace', file });
  const drop = useOneFile(replaceWith);
  const isAsked = useLeaveQuestion(guard) !== null;
  /** One in the trash is only looked at, and restored. */
  const mayChange = mayWrite && item?.state === 'active';
  /** A file that is no picture gets no new version here. */
  const mayReplace = mayChange && isPicture(item);
  /** Whoever put it there: words that are typed or on their way stay until they are saved or discarded. */
  const hasForm = mayChange || (mayWrite && holds !== null);
  const picture = useMemo(() => (item ? { site, item: item.id, version: item.current } : null), [site, item]);
  const change = item ? { core, site, item, onSaved: saved } : null;
  const closeDialog = () => setDialog(null);
  const cover = item && !isBusy && !isAsked ? <DropZone title={item.title} version={nextNumber(item)} /> : null;
  const body = (
    <Drawer
      title={item?.title ?? 'Picture'}
      onClose={close}
      testId="media-drawer"
      footer={
        item && mayWrite ? (
          <ItemActions item={item} isSettling={holds === 'sent'} onReplace={() => replaceWith(null)} onAsk={ask} />
        ) : undefined
      }
      drop={mayReplace ? { ...drop.target, cover } : undefined}
    >
      <TooManyFiles count={drop.tooMany} />
      {failure ? <MediaFailed failure={failure} onRetry={() => void read()} /> : null}
      {!item && !failure ? <p role="status">Loading the picture…</p> : null}
      {item && picture && change ? (
        <>
          {item.trashed ? <InTrash trashed={item.trashed} /> : null}
          <Face picture={picture} item={item} onLook={() => setLooking(item.current)} />
          <Names item={item} />
          <div ref={where}>
            <Uses site={site} item={item} using={using} />
          </div>
          {hasForm ? <ItemForm key={form} {...change} onHolds={setHolds} onDiscard={discard} /> : <Words item={item} />}
          <Versions
            site={site}
            item={item}
            uses={using.uses}
            onLook={setLooking}
            onRestore={mayReplace ? (version) => setDialog({ kind: 'restore', version }) : null}
          />
          <Technical item={item} />
        </>
      ) : null}
    </Drawer>
  );
  // Beside the drawer, not in it: each traps the focus for itself.
  return (
    <>
      {body}
      <Above>
        {dialog?.kind === 'move' && change ? <MoveDialog {...change} onClose={closeDialog} /> : null}
        {dialog?.kind === 'trash' && change ? <TrashDialog {...change} using={using} onClose={closeDialog} /> : null}
        {dialog?.kind === 'untrash' && change ? <RestoreItemDialog {...change} onClose={closeDialog} /> : null}
        {dialog?.kind === 'replace' && change ? (
          <ReplaceDialog {...change} api={api} using={using} dropped={dialog.file} onClose={closeDialog} />
        ) : null}
        {dialog?.kind === 'restore' && change ? (
          <RestoreDialog {...change} version={dialog.version} using={using} onClose={closeDialog} />
        ) : null}
        {looking !== null && item ? (
          <Viewer core={core} site={site} start={{ item, n: looking }} listing={listing} onClose={looked} />
        ) : null}
      </Above>
    </>
  );
}

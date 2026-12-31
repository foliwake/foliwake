// One picture: how it looks, where it is, its words and its versions.
import { useCallback, useContext, useEffect, useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaItem, MediaUses } from '../../api/media-types';
import { useApp } from '../../app-context';
import { LeaveGuardContext, useLeaveQuestion } from '../../shell/leave-guard';
import { ItemActions, type ItemDialog } from './ItemActions';
import { Face } from './Face';
import { type FormHolds, ItemForm } from './ItemForm';
import { MediaFailed } from './MediaStates';
import { MoveDialog } from './MoveDialog';
import { Above, DropZone, TooManyFiles, useOneFile } from './drop-replace';
import { ReplaceDialog } from './ReplaceDialog';
import { RestoreDialog } from './RestoreDialog';
import { StoreAgainDialog } from './StoreAgainDialog';
import { InTrash, RestoreItemDialog, TrashDialog } from './TrashDialogs';
import { Uses } from './Uses';
import { Versions, currentOf, nextNumber } from './Versions';
import { altState } from './alt-rows';
import { LINK_IT, isPicture } from './file-kind';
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
  /** Another number after each preview or publication, when the item may stand on other pages. */
  pages: number;
  /** Goes to the details of another item of the list. */
  onOpen: (id: string) => void;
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
  // As a page names it: ![…](asset:…) for a picture, […](asset:…) for any other file.
  const reference = `asset:${item.path}`;
  return (
    <section className="grid gap-1.5 text-sm" aria-label="Reference">
      <div className="flex flex-wrap items-center gap-3">
        <code className={cn(codeClass, 'px-2 py-1')} data-testid="media-path">
          {reference}
        </code>
        <CopyButton text={reference} label="reference" />
      </div>
      {isPicture(item) ? null : <p className="text-muted-foreground text-xs">{LINK_IT}</p>}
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

export function ItemDrawer(props: ItemDrawerProps) {
  const { core, site, id, mayWrite, listing, pages, onOpen, onChanged, onClose } = props;
  const { api } = useApp();
  const { item, failure, read, show } = useItem(core, site, id);
  const [dialog, setDialog] = useState<ItemDialog | null>(null);
  /** The version the viewer was opened with. */
  const [looking, setLooking] = useState<number | null>(null);
  const [holds, setHolds] = useState<FormHolds>(null);
  /** Another number is another form: one that starts from the saved words. */
  const [form, setForm] = useState(0);
  /** Another number reads the picture again: the storage may have its file again. */
  const [face, setFace] = useState(0);
  const using = useUses(core, site, item, pages);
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
    if (last !== id) onOpen(last);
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
  const change = item ? { core, site, item, onSaved: saved } : null;
  const closeDialog = () => setDialog(null);
  const cover = item && !isBusy && !isAsked ? <DropZone title={item.title} version={nextNumber(item)} /> : null;
  const body = (
    <Drawer
      title={item?.title ?? 'File'}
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
      {!item && !failure ? <p role="status">Loading the file…</p> : null}
      {item && change ? (
        <>
          {item.trashed ? <InTrash trashed={item.trashed} /> : null}
          <Face key={`face-${face}`} site={site} item={item} onLook={setLooking} />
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
          <ReplaceDialog
            {...change}
            {...{ api, using }}
            dropped={dialog.file}
            onStored={() => setFace((n) => n + 1)}
            onClose={closeDialog}
          />
        ) : null}
        {dialog?.kind === 'store-again' && item ? (
          <StoreAgainDialog {...{ api, site, item }} onStored={() => setFace((n) => n + 1)} onClose={closeDialog} />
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

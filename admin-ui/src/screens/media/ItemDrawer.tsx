// One picture: how it looks, where it is, its words and its versions.
import { useCallback, useEffect, useMemo, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaItem, SizedVersion } from '../../api/media-types';
import { useApp } from '../../app-context';
import { ItemForm } from './ItemForm';
import { MediaFailed } from './MediaStates';
import { MoveDialog } from './MoveDialog';
import { ReplaceDialog } from './ReplaceDialog';
import { RestoreDialog } from './RestoreDialog';
import { Thumb } from './Thumb';
import { Versions, currentOf, factsOf } from './Versions';
import { altState, spokenAlt } from './alt-rows';
import { type Failure, failureOf } from './use-media';

import { CopyButton } from '@/components/copy-button';
import { Drawer } from '@/components/drawer';
import { Modal } from '@/components/modal';
import { Button } from '@/components/ui/button';
import { codeClass, monoClass, reviewListClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

interface ItemDrawerProps {
  core: CoreClient;
  site: string;
  id: string;
  mayWrite: boolean;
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

/** The words of a picture for an account that may only look. */
function Words({ item }: { item: MediaItem }) {
  const texts = typeof item.alt === 'string' ? [['', item.alt]] : Object.entries(item.alt ?? {});
  return (
    <dl className={reviewListClass}>
      <div>
        <dt>Alt text</dt>
        <dd className="grid gap-1">
          {texts.map(([language, text]) => (
            <span key={language}>{language ? `${language}: ${text}` : text}</span>
          ))}
          {texts.every(([, text]) => text === '') ? altState(item.alt).label : null}
        </dd>
      </div>
      <div>
        <dt>Tags</dt>
        <dd>{item.tags.join(', ') || 'None'}</dd>
      </div>
    </dl>
  );
}

function Names({ item }: { item: MediaItem }) {
  return (
    <section className="grid gap-1.5 text-sm" aria-label="Path">
      <div className="flex flex-wrap items-center gap-3">
        <code className={cn(codeClass, 'px-2 py-1')} data-testid="media-path">
          {item.path}
        </code>
        <CopyButton text={item.path} label="path" />
      </div>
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

function DiscardDialog({ onKeep, onDiscard }: { onKeep: () => void; onDiscard: () => void }) {
  const footer = (
    <>
      <Button type="button" variant="outline" onClick={onDiscard}>
        Close without saving
      </Button>
      <Button type="button" onClick={onKeep}>
        Keep editing
      </Button>
    </>
  );
  return (
    <Modal title="Close without saving?" onClose={onKeep} footer={footer} testId="media-discard">
      <p>The title, alt text or tags you changed are not saved.</p>
    </Modal>
  );
}

export function ItemDrawer({ core, site, id, mayWrite, onChanged, onClose }: ItemDrawerProps) {
  const { api } = useApp();
  const { item, failure, read, show } = useItem(core, site, id);
  const [dialog, setDialog] = useState<'move' | 'replace' | 'discard' | SizedVersion | null>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const saved = (next: MediaItem | null) => {
    show(next);
    onChanged();
  };
  const close = () => (hasDraft ? setDialog('discard') : onClose());
  const picture = useMemo(() => (item ? { site, item: item.id, version: item.current } : null), [site, item]);
  const actions = (
    <>
      <Button type="button" onClick={() => setDialog('replace')}>
        Replace…
      </Button>
      <Button type="button" variant="outline" onClick={() => setDialog('move')}>
        Rename or move…
      </Button>
    </>
  );
  const change = item ? { core, site, item, onSaved: saved } : null;
  const closeDialog = () => setDialog(null);
  const body = (
    <Drawer
      title={item?.title ?? 'Picture'}
      onClose={close}
      testId="media-drawer"
      footer={item && mayWrite ? actions : undefined}
    >
      {failure ? <MediaFailed failure={failure} onRetry={() => void read()} /> : null}
      {!item && !failure ? <p role="status">Loading the picture…</p> : null}
      {item && picture && change ? (
        <>
          <div className="grid gap-2">
            <Thumb of={picture} profile="detail" alt={spokenAlt(item.alt, item.title)} className="h-64 rounded-lg" />
            <p className="text-muted-foreground text-xs">{factsOf(currentOf(item))} · private original</p>
          </div>
          <Names item={item} />
          {mayWrite ? <ItemForm {...change} onDraft={setHasDraft} /> : <Words item={item} />}
          <Versions site={site} item={item} onRestore={mayWrite ? setDialog : null} />
          <Technical item={item} />
        </>
      ) : null}
    </Drawer>
  );
  // Beside the drawer, not in it: each traps the focus for itself.
  return (
    <>
      {body}
      {dialog === 'move' && change ? <MoveDialog {...change} onClose={closeDialog} /> : null}
      {dialog === 'replace' && change ? <ReplaceDialog {...change} api={api} onClose={closeDialog} /> : null}
      {dialog === 'discard' ? <DiscardDialog onKeep={closeDialog} onDiscard={onClose} /> : null}
      {typeof dialog === 'object' && dialog && change ? (
        <RestoreDialog {...change} version={dialog} onClose={closeDialog} />
      ) : null}
    </>
  );
}

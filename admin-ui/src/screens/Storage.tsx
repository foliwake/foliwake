// Settings › Storage: where the site's releases live, from core's summary (one sentence, the facts of that
// kind, Last check with "Check now"), what can still be edited, and the owner's Reset storage.
// "Move storage…" opens the move drawer (where to, what moves, confirm); a started move then shows here
// instead of the summary while it runs, is cancelled or waits for the owner, and a finished or cancelled one
// adds its result to it. The old copy a move kept is offered at the bottom: Move back…, Remove old copy….
import { useMemo, useState } from 'react';

import { useApp } from '../app-context';
import { CoreClient } from '../api/core';
import type { MoveView } from '../api/storage-move-types';
import type { StorageSummary } from '../api/storage-types';
import type { SiteView } from '../api/types';
import { siteFieldErrors } from '../validation';
import { ResetStorageSection } from './reset-storage';
import { MoveDrawer } from './storage/move/MoveDrawer';
import { MoveDoneLine } from './storage/run/MoveDone';
import { CancelledLine, type CancelOperation } from './storage/run/MoveCancel';
import { MoveStatus, showsMove } from './storage/run/MoveStatus';
import { OldCopy } from './storage/run/OldCopy';
import { useCancelOperation } from './storage/run/use-cancel-operation';
import { useOldCopy } from './storage/run/use-old-copy';
import { useStorageMove, type StorageMoveRun } from './storage/run/use-storage-move';
import { KIND_NAME } from './storage/storage-kind';
import { StorageSettingsForm, hasStorageSettings } from './storage/StorageSettingsForm';
import { StorageSummarySheet } from './storage/StorageSummary';
import { useStorageSummary, type SummaryState } from './storage/use-storage-summary';
import { useSiteForm } from './useSiteForm';

import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { codeClass, panelClass } from '@/lib/classes';

/** Said only when the site's storage is not bound to it as expected. */
function BindingNotice({ site }: { site: SiteView }) {
  const { status, message } = site.binding;
  if (status === 'bound') return null;
  if (status === 'unbound')
    return <Note title="Storage is not set up for this site yet.">Preparing the site binds its storage.</Note>;
  return (
    <Note title="This site’s storage does not match its state." warning>
      {message ?? 'The binding could not be read.'}
    </Note>
  );
}

/** "Check now" writes test files to a bucket: said before it runs. */
function CheckNowConfirm({
  summary,
  onCancel,
  onRun,
}: {
  summary: StorageSummary;
  onCancel: () => void;
  onRun: () => void;
}) {
  const footer = (
    <>
      <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={onCancel}>
        Cancel
      </button>
      <button type="button" className={buttonVariants()} onClick={onRun}>
        Write and delete test files
      </button>
    </>
  );
  return (
    <Modal title="Check the storage now" onClose={onCancel} footer={footer} testId="storage-check-confirm">
      <Note title="This check writes to the bucket." warning>
        It creates temporary files under <code className={codeClass}>_probe/</code>
        {summary.bucket ? (
          <>
            {' '}
            in <code className={codeClass}>{summary.bucket}</code>
          </>
        ) : null}
        , reads them back, then deletes exactly those files.
      </Note>
      <p>
        It never touches live, preview or releases, and never creates a bucket. It also counts the site’s files. If
        cleanup is incomplete, the files left behind are listed.
      </p>
    </Modal>
  );
}

function SummaryPending({ state }: { state: Exclude<SummaryState, { state: 'ready' }> }) {
  if (state.state === 'failed') {
    return (
      <Note title="Where the releases live could not be read." warning>
        {state.message}
      </Note>
    );
  }
  return (
    <section className={panelClass} aria-busy="true" data-testid="storage-summary-loading">
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        <Spinner className="size-4" />
        Reading where the releases live…
      </p>
    </section>
  );
}

interface StorageSheetProps {
  site: string;
  core: CoreClient;
  storage: StorageSummaryRead;
  run: StorageMoveRun;
  owner: boolean;
  /** Opens the move drawer; `started`: focus the move's steps once they show (the owner just started it). */
  drawer: Pick<MoveDrawerState, 'show' | 'showBack' | 'started'>;
  stateDir: string;
  onCheckNow: (() => void) | null;
}

/** The result of the site's last move above the summary: finished, or cancelled. */
function MoveResult({ site, move, cancel }: { site: string; move: MoveView | null; cancel: CancelOperation | null }) {
  if (move?.state === 'done') return <MoveDoneLine move={move} />;
  if (move?.state === 'cancelled') return <CancelledLine site={site} move={move} operation={cancel} />;
  return null;
}

/** The move while it runs, is cancelled or waits; else the summary, with the last move's result and old copy. */
function StorageSheet({ site, core, storage, run, owner, drawer, ...sheet }: StorageSheetProps) {
  const move = run.read.state === 'ready' ? run.read.move : null;
  const cancel = useCancelOperation(core, site, move);
  const { summary } = storage;
  const removal = useOldCopy(core, site, summary.state === 'ready' ? summary.summary.previous : null, storage.reload);
  if (move && showsMove(move)) {
    const actions = { action: run.action, onStop: run.stop, onResume: run.resume, onCancel: run.cancel };
    const shown = { site, move, samples: run.samples, owner, cancel, focus: drawer.started };
    return <MoveStatus {...shown} {...actions} />;
  }
  if (summary.state !== 'ready') return <SummaryPending state={summary} />;
  const ready = summary.summary;
  // Moving back and removing are the installation owner's: core shows them the old copy's place.
  const mayAct = owner && ready.details === 'shown';
  const old = { previous: ready.previous, owner: mayAct, removal, current: KIND_NAME[ready.kind] };
  return (
    <StorageSummarySheet
      summary={ready}
      check={storage.check}
      lead={<MoveResult site={site} move={move} cancel={cancel} />}
      tail={<OldCopy {...old} onMoveBack={drawer.showBack} />}
      onMove={drawer.show}
      {...sheet}
    />
  );
}

/**
 * The owner's edits of the current storage and Reset storage; while a move is unfinished they wait (core
 * refuses a reset then, and the move copies from the storage these settings name).
 */
function OwnerSections({
  site,
  form,
  run,
}: {
  site: SiteView;
  form: ReturnType<typeof useSiteForm>;
  run: StorageMoveRun;
}) {
  const move = run.read.state === 'ready' ? run.read.move : null;
  if (move && showsMove(move)) {
    return (
      <p className="text-muted-foreground text-sm" data-testid="storage-owner-waits">
        Connection settings and Reset storage come back once the move has ended.
      </p>
    );
  }
  return (
    <>
      {hasStorageSettings(site, form.draft) ? <StorageSettingsForm site={site} form={form} /> : null}
      <ResetStorageSection site={site} />
    </>
  );
}

/** The move drawer: open or not, onto new storage or back onto the old copy, and whether a move started. */
function useMoveDrawer(run: StorageMoveRun) {
  const [open, setOpen] = useState<'move' | 'back' | null>(null);
  const [started, setStarted] = useState(false);
  const onStarted = () => {
    setOpen(null);
    setStarted(true);
    void run.refresh();
  };
  const show = () => setOpen('move');
  return { open, started, show, showBack: () => setOpen('back'), close: () => setOpen(null), onStarted };
}

type MoveDrawerState = ReturnType<typeof useMoveDrawer>;

type StorageSummaryRead = ReturnType<typeof useStorageSummary>;

interface StorageDialogsProps {
  core: CoreClient;
  ready: StorageSummary | null;
  drawer: MoveDrawerState;
  confirming: boolean;
  setConfirming: (confirming: boolean) => void;
  checkNow: () => Promise<void>;
}

/** The move drawer and the "Check now" confirmation, over the tab. */
function StorageDialogs({ core, ready, drawer, confirming, setConfirming, checkNow }: StorageDialogsProps) {
  if (!ready) return null;
  const run = () => {
    setConfirming(false);
    void checkNow();
  };
  return (
    <>
      {drawer.open ? (
        <MoveDrawer
          core={core}
          summary={ready}
          toOldCopy={drawer.open === 'back'}
          onClose={drawer.close}
          onStarted={drawer.onStarted}
        />
      ) : null}
      {confirming ? <CheckNowConfirm summary={ready} onCancel={() => setConfirming(false)} onRun={run} /> : null}
    </>
  );
}

export function StorageScreen({ site }: { site: SiteView }) {
  const app = useApp();
  const core = useMemo(() => new CoreClient(app.api), [app.api]);
  const own = (p: string) => p.startsWith('storage.') || p === 'stateDir';
  const form = useSiteForm(site, 'Storage settings', own, (raw) => siteFieldErrors(raw, 'storage'));
  const storage = useStorageSummary(core, site.id);
  const run = useStorageMove(core, site.id, storage.reload);
  const drawer = useMoveDrawer(run);
  const [confirming, setConfirming] = useState(false);
  const ready = storage.summary.state === 'ready' ? storage.summary.summary : null;
  const askCheckNow = () => (ready?.kind === 'local' ? void storage.checkNow() : setConfirming(true));
  const dialogs = { core, ready, drawer, confirming, setConfirming, checkNow: storage.checkNow };

  return (
    <>
      <div className="grid gap-4">
        <BindingNotice site={site} />
        <StorageSheet
          site={site.id}
          core={core}
          storage={storage}
          run={run}
          owner={app.owner}
          drawer={drawer}
          stateDir={site.resolved.stateDir ?? site.raw.stateDir}
          onCheckNow={ready?.details === 'shown' ? askCheckNow : null}
        />
        {app.owner ? <OwnerSections site={site} form={form} run={run} /> : null}
      </div>
      <StorageDialogs {...dialogs} />
    </>
  );
}

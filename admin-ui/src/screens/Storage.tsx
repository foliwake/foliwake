// Settings › Storage: where the site's releases live, from core's summary (one sentence, the facts of that
// kind, Last check with "Check now"), what can still be edited, and the owner's Reset storage.
// "Move storage…" opens the move drawer (where to, what moves, confirm); a started move then shows here
// instead of the summary while it runs or waits for the owner, and a finished one adds its result to it.
import { useMemo, useState } from 'react';

import { useApp } from '../app-context';
import { CoreClient } from '../api/core';
import type { StorageSummary } from '../api/storage-types';
import type { SiteView } from '../api/types';
import { siteFieldErrors } from '../validation';
import { ResetStorageSection } from './reset-storage';
import { MoveDrawer } from './storage/move/MoveDrawer';
import { keepsOldCopy, MoveDoneLine, OldCopyKept } from './storage/run/MoveDone';
import { CancellingNote, MoveStatus, showsMove } from './storage/run/MoveStatus';
import { useStorageMove, type StorageMoveRun } from './storage/run/use-storage-move';
import { StorageSettingsForm, hasStorageSettings } from './storage/StorageSettingsForm';
import { StorageSummarySheet } from './storage/StorageSummary';
import { useStorageSummary, type CheckNow, type SummaryState } from './storage/use-storage-summary';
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
  summary: SummaryState;
  run: StorageMoveRun;
  owner: boolean;
  /** Opens the move drawer; `started`: focus the move's steps once they show (the owner just started it). */
  drawer: Pick<MoveDrawerState, 'show' | 'started'>;
  stateDir: string;
  check: CheckNow;
  onCheckNow: (() => void) | null;
}

/** The move while it runs or waits; else the summary, with a finished move's result and its old copy. */
function StorageSheet({ site, summary, run, owner, drawer, ...sheet }: StorageSheetProps) {
  const move = run.read.state === 'ready' ? run.read.move : null;
  if (move && showsMove(move)) {
    const actions = { action: run.action, onStop: run.stop, onResume: run.resume };
    return (
      <MoveStatus site={site} move={move} samples={run.samples} owner={owner} focus={drawer.started} {...actions} />
    );
  }
  if (summary.state !== 'ready') return <SummaryPending state={summary} />;
  const done = move?.state === 'done' ? move : null;
  const kept = done && keepsOldCopy(summary.summary);
  return (
    <>
      <CancellingNote move={move} />
      <StorageSummarySheet
        summary={summary.summary}
        lead={done ? <MoveDoneLine move={done} /> : null}
        tail={kept ? <OldCopyKept move={done} /> : null}
        onMove={drawer.show}
        {...sheet}
      />
    </>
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

/** The move drawer: open or not, and whether the owner just started a move from it. */
function useMoveDrawer(run: StorageMoveRun) {
  const [open, setOpen] = useState(false);
  const [started, setStarted] = useState(false);
  const onStarted = () => {
    setOpen(false);
    setStarted(true);
    void run.refresh();
  };
  return { open, started, show: () => setOpen(true), close: () => setOpen(false), onStarted };
}

type MoveDrawerState = ReturnType<typeof useMoveDrawer>;

export function StorageScreen({ site }: { site: SiteView }) {
  const app = useApp();
  const core = useMemo(() => new CoreClient(app.api), [app.api]);
  const own = (p: string) => p.startsWith('storage.') || p === 'stateDir';
  const form = useSiteForm(site, 'Storage settings', own, (raw) => siteFieldErrors(raw, 'storage'));
  const { summary, check, checkNow, reload } = useStorageSummary(core, site.id);
  const run = useStorageMove(core, site.id, reload);
  const drawer = useMoveDrawer(run);
  const [confirming, setConfirming] = useState(false);
  const ready = summary.state === 'ready' ? summary.summary : null;
  const askCheckNow = () => (ready?.kind === 'local' ? void checkNow() : setConfirming(true));

  return (
    <>
      <div className="grid gap-4">
        <BindingNotice site={site} />
        <StorageSheet
          site={site.id}
          summary={summary}
          run={run}
          owner={app.owner}
          drawer={drawer}
          stateDir={site.resolved.stateDir ?? site.raw.stateDir}
          check={check}
          onCheckNow={ready?.details === 'shown' ? askCheckNow : null}
        />
        {app.owner ? <OwnerSections site={site} form={form} run={run} /> : null}
      </div>
      {drawer.open && ready ? (
        <MoveDrawer core={core} summary={ready} onClose={drawer.close} onStarted={drawer.onStarted} />
      ) : null}
      {confirming && ready ? (
        <CheckNowConfirm
          summary={ready}
          onCancel={() => setConfirming(false)}
          onRun={() => {
            setConfirming(false);
            void checkNow();
          }}
        />
      ) : null}
    </>
  );
}

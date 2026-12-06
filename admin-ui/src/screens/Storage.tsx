// Settings › Storage: where the site's releases live, from core's summary (one sentence, the facts of that
// kind, Last check with "Check now"), what can still be edited, and the owner's Reset storage.
// "Move storage…" opens the move drawer: pick a place, fill in its fields and check the connection.
import { useMemo, useState } from 'react';

import { useApp } from '../app-context';
import { CoreClient } from '../api/core';
import type { StorageSummary } from '../api/storage-types';
import type { SiteView } from '../api/types';
import { siteFieldErrors } from '../validation';
import { ResetStorageSection } from './reset-storage';
import { MoveDrawer } from './storage/move/MoveDrawer';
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

export function StorageScreen({ site }: { site: SiteView }) {
  const app = useApp();
  const core = useMemo(() => new CoreClient(app.api), [app.api]);
  const own = (p: string) => p.startsWith('storage.') || p === 'stateDir';
  const form = useSiteForm(site, 'Storage settings', own, (raw) => siteFieldErrors(raw, 'storage'));
  const { summary, check, checkNow } = useStorageSummary(core, site.id);
  const [moving, setMoving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const stateDir = site.resolved.stateDir ?? site.raw.stateDir;
  const ready = summary.state === 'ready' ? summary.summary : null;
  const owner = ready?.details === 'shown';
  const askCheckNow = () => (ready?.kind === 'local' ? void checkNow() : setConfirming(true));

  return (
    <>
      <div className="grid gap-4">
        <BindingNotice site={site} />
        {ready ? (
          <StorageSummarySheet
            summary={ready}
            stateDir={stateDir}
            check={check}
            onCheckNow={owner ? askCheckNow : null}
            onMove={() => setMoving(true)}
          />
        ) : (
          <SummaryPending state={summary as Exclude<SummaryState, { state: 'ready' }>} />
        )}
        {app.owner && hasStorageSettings(site, form.draft) ? <StorageSettingsForm site={site} form={form} /> : null}
        {app.owner ? <ResetStorageSection site={site} /> : null}
      </div>
      {moving && ready ? <MoveDrawer core={core} summary={ready} onClose={() => setMoving(false)} /> : null}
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

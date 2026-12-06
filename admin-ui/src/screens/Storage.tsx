// Settings › Storage: where the site's releases live (one sentence, the facts of that kind), what can still
// be edited, the connection checks and the owner's Reset storage. "Move storage…" says that moving is not
// available yet; the engine has no move operation.
import { useState } from 'react';

import { useApp } from '../app-context';
import type { SiteView } from '../api/types';
import { CheckResultView } from '../components/save';
import { siteFieldErrors } from '../validation';
import { ResetStorageSection } from './reset-storage';
import { checkKey } from './shared';
import { MoveStorageDialog } from './storage/MoveStorageDialog';
import { StorageSettingsForm, hasStorageSettings } from './storage/StorageSettingsForm';
import { StorageSummarySheet } from './storage/StorageSummary';
import { summarizeStorage, type StorageKind } from './storage/storage-kind';
import { useSiteForm } from './useSiteForm';

import { ICON } from '@/components/icons';
import { Modal } from '@/components/modal';
import { Note } from '@/components/note';

import { TitleIcon } from '@/components/title-icon';
import { buttonVariants } from '@/components/ui/button';
import { panelClass } from '@/lib/classes';

function readAccessText(kind: StorageKind): string {
  const what =
    kind === 'local'
      ? 'The folder can be read and belongs to this site.'
      : 'The bucket answers, belongs to this site and the key variables are set.';
  return `${what} Changes nothing. Does not prove that publishing works.`;
}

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

export function StorageScreen({ site }: { site: SiteView }) {
  const app = useApp();
  const own = (p: string) => p.startsWith('storage.') || p === 'stateDir';
  const form = useSiteForm(site, 'Storage settings', own, (raw) => siteFieldErrors(raw, 'storage'));
  const [confirmWrite, setConfirmWrite] = useState(false);
  const [moving, setMoving] = useState(false);
  const accessKey = checkKey(site.id, 'storage-access');
  const writeKey = checkKey(site.id, 'storage-write');
  const busy = app.checks[accessKey]?.state === 'running' || app.checks[writeKey]?.state === 'running';
  const summary = summarizeStorage(site.raw.storage, site.credentials);
  const stateDir = site.resolved.stateDir ?? site.raw.stateDir;

  return (
    <>
      <div className="grid gap-4">
        <div className="grid gap-4">
          <BindingNotice site={site} />
          <StorageSummarySheet
            siteId={site.id}
            summary={summary}
            stateDir={stateDir}
            owner={app.owner}
            onMove={() => setMoving(true)}
          />
          {app.owner && hasStorageSettings(site, form.draft) ? <StorageSettingsForm site={site} form={form} /> : null}
          <section className={panelClass}>
            <h2 className="flex items-center gap-2">
              <TitleIcon icon={ICON.check} />
              Connection checks
            </h2>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3>Read access</h3>
                <p>{readAccessText(summary.kind)}</p>
              </div>
              <button
                type="button"
                className={buttonVariants({ variant: 'outline' })}
                disabled={busy || Boolean(site.problem)}
                onClick={() => void app.runCheck(accessKey, () => app.api.checkStorageAccess(site.id))}
              >
                <ICON.check aria-hidden="true" />
                Check access
              </button>
            </div>
            <CheckResultView
              run={app.checks[accessKey]}
              currentRevision={app.project.revision}
              testId="check-storage-access"
            />
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3>Publishing permissions</h3>
                <p>
                  <strong>Writes to storage:</strong> creates temporary objects under <code>_probe/</code>, checks
                  immutable creation and conditional updates, then deletes them.
                </p>
              </div>
              <button
                type="button"
                className={buttonVariants({ variant: 'outline' })}
                disabled={busy || Boolean(site.problem)}
                onClick={() => setConfirmWrite(true)}
              >
                Test permissions…
              </button>
            </div>
            <CheckResultView
              run={app.checks[writeKey]}
              currentRevision={app.project.revision}
              testId="check-storage-write"
            />
          </section>
          {app.owner ? <ResetStorageSection site={site} /> : null}
        </div>
      </div>
      {moving ? <MoveStorageDialog siteId={site.id} kind={summary.kind} onClose={() => setMoving(false)} /> : null}
      {confirmWrite ? (
        <Modal
          title="Test publishing permissions"
          onClose={() => setConfirmWrite(false)}
          footer={
            <>
              <button
                type="button"
                className={buttonVariants({ variant: 'outline' })}
                onClick={() => setConfirmWrite(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={buttonVariants()}
                onClick={() => {
                  setConfirmWrite(false);
                  void app.runCheck(writeKey, () => app.api.checkStorageWrite(site.id));
                }}
              >
                Write and delete test objects
              </button>
            </>
          }
        >
          <div data-testid="storage-write-warning">
            <Note title="This test writes to the bucket." warning>
              It creates temporary objects under <code>_probe/admin-&lt;random&gt;/</code> in{' '}
              <code>{site.raw.storage.bucket}</code>, then deletes exactly those objects.
            </Note>
            <p>
              It never touches live/preview references, releases or content, and never creates a bucket. If cleanup is
              incomplete, the remaining keys are listed.
            </p>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

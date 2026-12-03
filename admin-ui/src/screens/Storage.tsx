import { useState } from 'react';

import { useApp } from '../app-context';
import type { SiteView } from '../api/types';
import { CheckResultView, ExternalChangeNotice, SaveRow, SiteSavedNotice } from '../components/save';
import { siteFieldErrors } from '../validation';
import { ResetStorageSection } from './reset-storage';
import { ProblemNotice, checkKey } from './shared';
import { useSiteForm } from './useSiteForm';

import { CredentialField, TextField } from '@/components/fields';
import { ICON } from '@/components/icons';
import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { PageHeader } from '@/components/page-header';
import { TitleIcon } from '@/components/title-icon';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { panelClass, sectionIntroClass, settingsLayoutClass, sideNoteClass } from '@/lib/classes';

const BOUND_REASON = 'Fixed once the site is bound. Moving storage needs a migration (CLI adoption), not an edit.';

export function StorageScreen({ site }: { site: SiteView }) {
  const app = useApp();
  const own = (p: string) => p.startsWith('storage.') || p === 'stateDir';
  const form = useSiteForm(site, 'Storage settings', own, (raw) => siteFieldErrors(raw, 'storage'));
  const { draft, setDraft, errors } = form;
  const bound = new Set(site.boundFields);
  const [confirmWrite, setConfirmWrite] = useState(false);
  const accessKey = checkKey(site.id, 'storage-access');
  const writeKey = checkKey(site.id, 'storage-write');
  const busy = app.checks[accessKey]?.state === 'running' || app.checks[writeKey]?.state === 'running';
  const setStorage = (patch: Partial<typeof draft.storage>) => setDraft((d) => ({ ...d, storage: { ...d.storage, ...patch } }));

  return (
    <>
      <PageHeader title="Publication storage" description="Where Foliwake keeps the files it serves to visitors." />
      <ProblemNotice site={site} />
      <SiteSavedNotice siteId={site.id} />
      <div className={settingsLayoutClass}>
        <div className="grid gap-4">
          <form className={panelClass} onSubmit={(e) => void form.submit(e)} noValidate aria-label="Storage connection">
            {form.externalChange && form.outcome?.kind !== 'conflict' ? <ExternalChangeNotice onReread={form.reload} /> : null}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="flex items-center gap-2">
                <TitleIcon icon={ICON.storage} />
                Storage connection
              </h2>
              {site.binding.status === 'bound' ? <Badge variant="neutral">Bound to this site</Badge> : <Badge variant="warning">Not initialized</Badge>}
            </div>
            <p className={sectionIntroClass}>
              Generated HTML, images, code releases and live/preview references. Any S3-compatible service (AWS S3, Cloudflare R2, SeaweedFS…).
            </p>
            <TextField
              label="Endpoint"
              name="storage.endpoint"
              value={draft.storage.endpoint}
              onChange={(endpoint) => setStorage({ endpoint })}
              mono
              required
              readOnly={bound.has('storage.endpoint')}
              readOnlyReason={bound.has('storage.endpoint') ? BOUND_REASON : undefined}
              error={errors['storage.endpoint']}
              help="S3-compatible endpoint URL."
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField
                label="Bucket"
                name="storage.bucket"
                value={draft.storage.bucket}
                onChange={(bucket) => setStorage({ bucket })}
                mono
                required
                readOnly={bound.has('storage.bucket')}
                readOnlyReason={bound.has('storage.bucket') ? BOUND_REASON : undefined}
                error={errors['storage.bucket']}
                help="One bucket per site."
              />
              <TextField
                label="Signing region"
                name="storage.region"
                value={draft.storage.region ?? ''}
                onChange={(region) => setStorage({ region: region || undefined } as Partial<typeof draft.storage>)}
                mono
                error={errors['storage.region']}
                help="For example auto (R2) or us-east-1."
              />
            </div>
            <TextField
              label="State folder"
              name="stateDir"
              value={draft.stateDir}
              onChange={(stateDir) => setDraft((d) => ({ ...d, stateDir }))}
              mono
              required
              readOnly={bound.has('stateDir')}
              readOnlyReason={bound.has('stateDir') ? BOUND_REASON : undefined}
              error={errors.stateDir}
              help="Local publisher state on the Foliwake server."
            />
            <hr />
            <h2 className="flex items-center gap-2">
              <TitleIcon icon={ICON.credentials} />
              Credential references
            </h2>
            <p className={sectionIntroClass}>
              Environment-variable names only. Secret values stay on the server. An explicitly named variable that is missing fails clearly; it never falls back
              to other keys.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <CredentialField
                label="Access key variable"
                name="storage.accessKeyEnv"
                value={draft.storage.accessKeyEnv ?? ''}
                onChange={(v) => setStorage({ accessKeyEnv: v || undefined } as Partial<typeof draft.storage>)}
                status={site.credentials.accessKey?.status ?? null}
                savedName={site.credentials.accessKey?.env ?? null}
                error={errors['storage.accessKeyEnv']}
              />
              <CredentialField
                label="Secret key variable"
                name="storage.secretKeyEnv"
                value={draft.storage.secretKeyEnv ?? ''}
                onChange={(v) => setStorage({ secretKeyEnv: v || undefined } as Partial<typeof draft.storage>)}
                status={site.credentials.secretKey?.status ?? null}
                savedName={site.credentials.secretKey?.env ?? null}
                error={errors['storage.secretKeyEnv']}
              />
            </div>
            <SaveRow outcome={form.outcome} busy={form.busy} onReload={form.reload} otherProblems={form.otherProblems} />
          </form>
          <section className={panelClass}>
            <h2 className="flex items-center gap-2">
              <TitleIcon icon={ICON.check} />
              Connection checks
            </h2>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3>Read access</h3>
                <p>Bucket reachable, binding matches this site, credentials present. Changes nothing. Does not prove that publishing works.</p>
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
            <CheckResultView run={app.checks[accessKey]} currentRevision={app.project.revision} testId="check-storage-access" />
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3>Publishing permissions</h3>
                <p>
                  <strong>Writes to the bucket:</strong> creates temporary objects under <code>_probe/</code>, checks immutable creation and conditional updates,
                  then deletes them.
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
            <CheckResultView run={app.checks[writeKey]} currentRevision={app.project.revision} testId="check-storage-write" />
          </section>
          <ResetStorageSection site={site} />
        </div>
        <aside className={sideNoteClass}>
          <h3>One site, one boundary</h3>
          <p>This site’s bucket holds its own live and preview pointers. Other sites keep separate buckets and state.</p>
          <hr />
          <h3>Configured ≠ verified</h3>
          <p>Having credential variables doesn’t prove access. Reading a bucket doesn’t prove that conditional writes work.</p>
          <p>Checks run only when you request them. No background bucket scans.</p>
        </aside>
      </div>
      {confirmWrite ? (
        <Modal
          title="Test publishing permissions"
          onClose={() => setConfirmWrite(false)}
          footer={
            <>
              <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={() => setConfirmWrite(false)}>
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
              It creates temporary objects under <code>_probe/admin-&lt;random&gt;/</code> in <code>{site.raw.storage.bucket}</code>, then deletes exactly those
              objects.
            </Note>
            <p>It never touches live/preview references, releases or content, and never creates a bucket. If cleanup is incomplete, the remaining keys are listed.</p>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

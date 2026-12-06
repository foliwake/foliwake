// Settings › Storage, what can still be edited: the signing region and the key variable NAMES (not for
// this server's disk, where they mean nothing), and endpoint, bucket and state folder only while the
// server still lets them change. Saving is the same as before: the whole site entry with its revision,
// the server's validation and its refusal of a stale draft.
import type { SiteView } from '../../api/types';
import { ExternalChangeNotice, SaveRow } from '../../components/save';
import { InlineSaved } from '../../components/inline-saved';
import type { useSiteForm } from '../useSiteForm';

import { CredentialField, TextField } from '@/components/fields';
import { ICON } from '@/components/icons';
import { TitleIcon } from '@/components/title-icon';
import { panelClass, sectionIntroClass } from '@/lib/classes';

import { storageKind, usesKeys } from './storage-kind';

type SiteForm = ReturnType<typeof useSiteForm>;
type Storage = SiteForm['draft']['storage'];

/** The fields of the storage entry the server lets this site change. */
function editableFields(site: SiteView) {
  const bound = new Set(site.boundFields);
  return {
    endpoint: !bound.has('storage.endpoint'),
    bucket: !bound.has('storage.bucket'),
    stateDir: !bound.has('stateDir'),
  };
}

/** Whether the form has anything to edit for this site; local disk with a bound place has nothing. */
export function hasStorageSettings(site: SiteView, draft: SiteForm['draft']): boolean {
  const open = editableFields(site);
  return usesKeys(storageKind(draft.storage)) || open.endpoint || open.bucket || open.stateDir;
}

function PlaceFields({
  site,
  form,
  setStorage,
}: {
  site: SiteView;
  form: SiteForm;
  setStorage: (patch: Partial<Storage>) => void;
}) {
  const open = editableFields(site);
  const { draft, setDraft, errors } = form;
  return (
    <>
      {open.endpoint ? (
        <TextField
          label="Endpoint"
          name="storage.endpoint"
          value={draft.storage.endpoint}
          onChange={(endpoint) => setStorage({ endpoint })}
          mono
          required
          error={errors['storage.endpoint']}
          help="file:///… for a folder on this server, or the address of an S3-compatible service."
        />
      ) : null}
      {open.bucket ? (
        <TextField
          label="Bucket"
          name="storage.bucket"
          value={draft.storage.bucket}
          onChange={(bucket) => setStorage({ bucket })}
          mono
          required
          error={errors['storage.bucket']}
          help="One bucket per site. It cannot change once the site is set up."
        />
      ) : null}
      {open.stateDir ? (
        <TextField
          label="State folder"
          name="stateDir"
          value={draft.stateDir}
          onChange={(stateDir) => setDraft((d) => ({ ...d, stateDir }))}
          mono
          required
          error={errors.stateDir}
          help="Where the server keeps this site’s state."
        />
      ) : null}
    </>
  );
}

function KeyFields({
  site,
  form,
  setStorage,
}: {
  site: SiteView;
  form: SiteForm;
  setStorage: (patch: Partial<Storage>) => void;
}) {
  const { draft, errors } = form;
  const r2 = storageKind(draft.storage) === 'r2';
  return (
    <>
      <TextField
        label="Signing region"
        name="storage.region"
        value={draft.storage.region ?? ''}
        onChange={(region) => setStorage({ region: region || undefined } as Partial<Storage>)}
        mono
        error={errors['storage.region']}
        help={r2 ? 'Cloudflare R2 uses auto.' : 'For example us-east-1.'}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <CredentialField
          label="Access key variable"
          name="storage.accessKeyEnv"
          value={draft.storage.accessKeyEnv ?? ''}
          onChange={(v) => setStorage({ accessKeyEnv: v || undefined } as Partial<Storage>)}
          status={site.credentials.accessKey?.status ?? null}
          savedName={site.credentials.accessKey?.env ?? null}
          error={errors['storage.accessKeyEnv']}
        />
        <CredentialField
          label="Secret key variable"
          name="storage.secretKeyEnv"
          value={draft.storage.secretKeyEnv ?? ''}
          onChange={(v) => setStorage({ secretKeyEnv: v || undefined } as Partial<Storage>)}
          status={site.credentials.secretKey?.status ?? null}
          savedName={site.credentials.secretKey?.env ?? null}
          error={errors['storage.secretKeyEnv']}
        />
      </div>
    </>
  );
}

export function StorageSettingsForm({ site, form }: { site: SiteView; form: SiteForm }) {
  const setStorage = (patch: Partial<Storage>) => form.setDraft((d) => ({ ...d, storage: { ...d.storage, ...patch } }));
  const keys = usesKeys(storageKind(form.draft.storage));
  return (
    <form
      className={panelClass}
      onSubmit={(e) => void form.submit(e)}
      noValidate
      aria-labelledby="storage-settings-title"
    >
      {form.externalChange && form.outcome?.kind !== 'conflict' ? (
        <ExternalChangeNotice onReread={form.reload} />
      ) : null}
      <header className="grid gap-1">
        <h2 id="storage-settings-title" className="flex items-center gap-2">
          <TitleIcon icon={ICON.credentials} />
          Connection settings
        </h2>
        {keys ? (
          <p className={sectionIntroClass}>
            Variable names only: the keys themselves stay on the server and never pass through this page. A named
            variable that is not set fails clearly; Foliwake never falls back to other keys.
          </p>
        ) : null}
      </header>
      <PlaceFields site={site} form={form} setStorage={setStorage} />
      {keys ? <KeyFields site={site} form={form} setStorage={setStorage} /> : null}
      <SaveRow
        outcome={form.outcome}
        busy={form.busy}
        onReload={form.reload}
        otherProblems={form.otherProblems}
        label="Save storage"
        compact
        aside={<InlineSaved siteId={site.id} what="Storage settings" />}
      />
    </form>
  );
}

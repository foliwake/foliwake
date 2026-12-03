// The four editing stages of the setup page. Each renders labelled fields for
// one part of the site entry; checks are explicit buttons that run on the
// SAVED draft (the page saves first). Results come from the server only.
import { useApp } from '../../app-context';
import type { DraftCheck, DraftView, PluginDescriptor, SiteIdRules } from '../../api/types';
import { defaultValue, type FieldErrors } from '../../forms/schema';
import { OwnsField, PluginFields, PluginPicker } from '../sources';
import { GeneratedAddresses, useAddressPreview } from '../addresses-managed';
import { SOURCE_ID, connectionOf, defaultStateDir, idHint, suggestId, type SetupForm } from './model';

import { CredentialField, FieldError, TextField } from '@/components/fields';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { disclosureClass, optionCardClass } from '@/lib/classes';
import { formatTime } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface StageProps {
  form: SetupForm;
  set: (patch: Partial<SetupForm>) => void;
  errors: FieldErrors;
  draft: DraftView | null;
  /** The site entry the form currently describes (unsaved edits included). */
  site: Record<string, unknown>;
  busy: string | null;
  onCheck: (kind: 'repository' | 'storage-access' | { source: string }) => void;
}

/** A stored check, unless the connection fields changed since (then it no longer applies). */
export function currentCheck(draft: DraftView | null, site: Record<string, unknown>, key: string): DraftCheck | null {
  const check = draft?.checks[key];
  if (!check || !draft) return null;
  return connectionOf(draft.site, key) === connectionOf(site, key) ? check : null;
}

export function CheckRow({ label, what, checkKey, draft, site, busy, onRun, testId }: { label: string; what: string; checkKey: string; draft: DraftView | null; site: Record<string, unknown>; busy: string | null; onRun: () => void; testId: string }) {
  const running = busy === `check:${checkKey}` || draft?.operation?.kind === `check:${checkKey}`;
  const check = currentCheck(draft, site, checkKey);
  const changed = !check && Boolean(draft?.checks[checkKey]);
  const interrupted = draft?.lastOperation?.kind === `check:${checkKey}` && draft.lastOperation.outcome === 'interrupted' && !check;
  return (
    <div className="bg-muted/30 mt-4 flex flex-col items-start gap-3.5 rounded-lg border p-3.5 md:flex-row" data-testid={testId} aria-live="polite">
      <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={onRun} disabled={busy !== null || Boolean(draft?.operation)}>
        {running ? 'Checking…' : label}
      </button>
      <div className="grid min-w-0 gap-1.5">
        {running ? (
          <Badge variant="info">Checking</Badge>
        ) : check ? (
          <Badge variant={check.ok ? 'good' : 'warning'}>{check.ok ? 'Check passed' : 'Check failed'}</Badge>
        ) : (
          <Badge variant="neutral">{changed ? 'Settings changed: check again' : 'Not checked'}</Badge>
        )}
        {check && !running ? (
          <p className="wrap-anywhere">
            {check.message} <span className="text-muted-foreground">Checked {formatTime(check.checkedAt)}.</span>
          </p>
        ) : null}
        {interrupted && !running ? (
          <p className="text-warning wrap-anywhere">The last check was interrupted when the admin restarted; its result is unknown. Run it again.</p>
        ) : null}
        {!check && !running && !interrupted ? <p className="text-muted-foreground wrap-anywhere">{what}</p> : null}
        {check && !check.ok && check.items?.length ? (
          <details className={cn(disclosureClass, 'mt-4 border-t pt-3')}>
            <summary>Check details</summary>
            <ul>
              {check.items.map((i) => (
                <li key={`${i.name}:${i.message}`}>
                  {i.ok ? '✓' : '✗'} <strong>{i.name}</strong>: {i.message}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Website

export function WebsiteStage({ form, set, errors, draft, site, rules, managed }: StageProps & { rules: SiteIdRules | null; managed: boolean }) {
  const fixed = Boolean(draft?.finalized);
  const resolved = useAddressPreview(null, form.id ? ({ ...site, id: form.id } as never) : null, Boolean(form.id));
  const hint = form.id ? idHint(form.id, rules, managed, form.branchOff) : undefined;
  return (
    <>
      <TextField
        label="Website name"
        name="name"
        value={form.name}
        required
        error={errors.name}
        help="For example, My website. Shown in this dashboard while you set the website up."
        onChange={(name) => set({ name, ...(form.idEdited || fixed ? {} : { id: suggestId(name, rules), ...(form.stateDirEdited ? {} : { stateDir: defaultStateDir(suggestId(name, rules)) }) }) })}
      />
      <TextField
        label="Site ID"
        name="id"
        value={form.id}
        mono
        required
        readOnly={fixed}
        readOnlyReason={fixed ? 'The site exists now; its ID stays fixed.' : undefined}
        error={errors.id ?? hint}
        help={
          <>
            Suggested from the name; you can change it. {managed ? 'Used in generated addresses and storage records.' : 'Used in storage records and to tell websites apart.'}
            {rules ? (
              <ul className="mt-1.5 list-disc pl-5" data-testid="site-id-rules">
                {rules.rules.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            ) : null}
          </>
        }
        onChange={(id) => set({ id: id.trim().toLowerCase(), idEdited: true })}
      />
      {managed ? (
        <GeneratedAddresses addresses={resolved.addresses} pending={resolved.pending} title="Website addresses" />
      ) : (
        <>
          <TextField
            label="Live hosts"
            name="liveHosts"
            value={form.liveHosts}
            mono
            required
            error={errors.liveHosts}
            help="Host names, comma-separated, for example www.example.com. They must be unique across all websites."
            onChange={(liveHosts) => set({ liveHosts })}
          />
          <TextField
            label="Preview host"
            name="previewBaseHost"
            value={form.previewBaseHost}
            mono
            required
            error={errors.previewBaseHost}
            help="The host name of the author preview, for example preview.example.com."
            onChange={(previewBaseHost) => set({ previewBaseHost })}
          />
          <p className="text-muted-foreground block text-xs">
            Configured addresses are not proof that DNS or TLS work: Foliwake does not create DNS records or certificates.
          </p>
        </>
      )}
      {resolved.fields.id && !errors.id ? <FieldError>{resolved.fields.id}</FieldError> : null}
      <details
        className={cn(disclosureClass, 'mt-4 border-t pt-3')}
        open={Boolean((managed && (form.liveHosts || form.previewBaseHost || form.branchOff)) || errors.previewTokenEnv || errors.branchHostDomain)}
      >
        <summary>Advanced</summary>
        {managed ? (
          <>
            <TextField
              label="Custom live hosts"
              name="liveHosts"
              value={form.liveHosts}
              mono
              error={errors.liveHosts}
              help="Leave empty to use the generated live address."
              onChange={(liveHosts) => set({ liveHosts })}
            />
            <TextField
              label="Custom preview host"
              name="previewBaseHost"
              value={form.previewBaseHost}
              mono
              error={errors.previewBaseHost}
              help="Leave empty to use the generated preview address."
              onChange={(previewBaseHost) => set({ previewBaseHost })}
            />
            <div className="flex items-start gap-2.5">
              <Checkbox
                id="setup-branch-off"
                className="mt-0.5"
                checked={form.branchOff}
                onChange={(e) => set({ branchOff: e.target.checked })}
                disabled={fixed}
              />
              <div>
                <label className="text-sm font-medium" htmlFor="setup-branch-off">
                  No branch preview addresses for this website
                </label>
                <small className="text-muted-foreground block text-xs">Needed when the ID is longer than the branch preview limit.</small>
                {errors.branchHostDomain ? <FieldError>{errors.branchHostDomain}</FieldError> : null}
              </div>
            </div>
          </>
        ) : null}
        <CredentialField
          label="Preview password variable"
          name="previewTokenEnv"
          value={form.previewTokenEnv}
          onChange={(previewTokenEnv) => set({ previewTokenEnv: previewTokenEnv.trim() })}
          status={null}
          savedName={null}
          error={errors.previewTokenEnv}
          help="Optional. The NAME of the environment variable that holds the preview password; never the password itself."
        />
      </details>
    </>
  );
}

// ------------------------------------------------------------------ Content

export function ContentStage({ form, set, errors, draft, site, busy, onCheck }: StageProps) {
  const { plugins } = useApp();
  const installed = plugins.plugins.filter((p): p is PluginDescriptor => p.status === 'installed');
  const plugin = installed.find((p) => p.id === form.plugin);
  const base = `sources.${SOURCE_ID}`;
  return (
    <>
      <PluginPicker
        name="setup-plugin"
        selected={form.plugin}
        onChoose={(id) => {
          const p = installed.find((x) => x.id === id);
          if (p) set({ plugin: id, settings: defaultValue(p.configSchema) as Record<string, unknown>, credentials: {} });
        }}
      />
      {errors[`${base}.plugin`] ? <FieldError>{errors[`${base}.plugin`]}</FieldError> : null}
      {plugin ? (
        <PluginFields
          plugin={plugin}
          base={base}
          settings={form.settings}
          credentials={form.credentials}
          errors={errors}
          onSettings={(settings) => set({ settings })}
          onCredential={(name, env) => set({ credentials: { ...form.credentials, [name]: env } })}
        />
      ) : null}
      <OwnsField value={form.ownsText} name={`${base}.owns`} error={errors[`${base}.owns`]} onChange={(ownsText) => set({ ownsText })} />
      {errors.sources ? <FieldError>{errors.sources}</FieldError> : null}
      <CheckRow
        label="Check connection"
        what="Contacts the content source with these settings. Nothing is fetched into the website, previewed or published."
        checkKey={`source:${SOURCE_ID}`}
        draft={draft}
        site={site}
        busy={busy}
        onRun={() => onCheck({ source: SOURCE_ID })}
        testId="setup-check-source"
      />
    </>
  );
}

// ------------------------------------------------------------------ Frontend

export function FrontendStage({ form, set, errors, draft, site, busy, onCheck }: StageProps) {
  return (
    <>
      <fieldset className="mb-4 grid gap-2 [&_legend]:mb-2 [&_legend]:font-semibold">
        <legend>Where the website code comes from</legend>
        <label className={optionCardClass}>
          <input
            type="radio"
            className="accent-primary mt-0.5 size-4"
            name="frontend-mode"
            value="repository"
            checked={form.frontendMode === 'repository'}
            onChange={() => set({ frontendMode: 'repository' })}
          />
          <span>
            <strong>Git repository</strong>
            <small>A checkout on this server whose origin is the repository below.</small>
          </span>
        </label>
        <label className={optionCardClass}>
          <input
            type="radio"
            className="accent-primary mt-0.5 size-4"
            name="frontend-mode"
            value="local"
            checked={form.frontendMode === 'local'}
            onChange={() => set({ frontendMode: 'local' })}
          />
          <span>
            <strong>Local folder only</strong>
            <small>A Git checkout on this server without a remote.</small>
          </span>
        </label>
      </fieldset>
      {form.frontendMode === 'repository' ? (
        <TextField
          label="Repository"
          name="code.repository"
          value={form.repository}
          mono
          required
          error={errors['code.repository']}
          help="For example https://github.com/example/my-website."
          onChange={(repository) => set({ repository: repository.trim() })}
        />
      ) : null}
      <TextField
        label="Code folder on the server"
        name="code.root"
        value={form.codeRoot}
        mono
        required
        error={errors['code.root']}
        help="The Git checkout Foliwake reads. Relative paths resolve against the configuration file."
        onChange={(codeRoot) => set({ codeRoot })}
      />
      <TextField
        label="Default branch"
        name="code.defaultBranch"
        value={form.defaultBranch}
        mono
        error={errors['code.defaultBranch']}
        help="The branch whose code renders the author preview. Branch previews are separate."
        onChange={(defaultBranch) => set({ defaultBranch: defaultBranch.trim() })}
      />
      {errors.code ? <FieldError>{errors.code}</FieldError> : null}
      <CheckRow
        label="Check frontend"
        what="Verifies the folder is a Git checkout (and its origin, for a repository). Git is not changed."
        checkKey="repository"
        draft={draft}
        site={site}
        busy={busy}
        onRun={() => onCheck('repository')}
        testId="setup-check-frontend"
      />
    </>
  );
}

// ------------------------------------------------------------------ Hosting

export function HostingStage({ form, set, errors, draft, site, busy, onCheck }: StageProps) {
  // Asked only when this installation has a cache: without a purge token the engine never refreshes the cache for this website.
  const cached = useApp().cdn.current !== 'none';
  return (
    <>
      <TextField
        label="Bucket name"
        name="storage.bucket"
        value={form.bucket}
        mono
        required
        error={errors['storage.bucket']}
        help="The bucket must already exist and be used by this website only. Foliwake never creates it."
        onChange={(bucket) => set({ bucket: bucket.trim() })}
      />
      <TextField
        label="Storage service endpoint"
        name="storage.endpoint"
        value={form.endpoint}
        mono
        required
        error={errors['storage.endpoint']}
        help={
          form.endpoint
            ? 'S3-compatible endpoint; prefilled with the service other websites of this installation use.'
            : 'S3-compatible endpoint, for example https://s3.us-east-1.amazonaws.com.'
        }
        onChange={(endpoint) => set({ endpoint: endpoint.trim() })}
      />
      <details
        className={cn(disclosureClass, 'mt-4 border-t pt-3')}
        open={Boolean(errors['storage.accessKeyEnv'] || errors['storage.secretKeyEnv'] || errors.stateDir || errors['storage.region'])}
      >
        <summary>Advanced</summary>
        <TextField
          label="Signing region"
          name="storage.region"
          value={form.region}
          mono
          error={errors['storage.region']}
          help="Leave empty for us-east-1."
          onChange={(region) => set({ region: region.trim() })}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <CredentialField
            label="Access key variable"
            name="storage.accessKeyEnv"
            value={form.accessKeyEnv}
            onChange={(accessKeyEnv) => set({ accessKeyEnv: accessKeyEnv.trim() })}
            status={null}
            savedName={null}
            error={errors['storage.accessKeyEnv']}
          />
          <CredentialField
            label="Secret key variable"
            name="storage.secretKeyEnv"
            value={form.secretKeyEnv}
            onChange={(secretKeyEnv) => set({ secretKeyEnv: secretKeyEnv.trim() })}
            status={null}
            savedName={null}
            error={errors['storage.secretKeyEnv']}
          />
        </div>
        <TextField
          label="State folder"
          name="stateDir"
          value={form.stateDirEdited ? form.stateDir : defaultStateDir(form.id)}
          mono
          error={errors.stateDir}
          help="Publisher state on this server, unique to this website. Relative paths resolve against the configuration file."
          onChange={(stateDir) => set({ stateDir, stateDirEdited: true })}
        />
      </details>
      {cached ? (
        // Its own group: not part of the Advanced storage settings above.
        <div className="mt-4 border-t pt-3 [&>h3]:text-sm" data-testid="setup-cache">
          <h3 className="mt-1 mb-2">Cache</h3>
          <CredentialField
            label="Cache purge token variable"
            name="cache.purgeTokenEnv"
            value={form.purgeTokenEnv}
            onChange={(purgeTokenEnv) => set({ purgeTokenEnv: purgeTokenEnv.trim() })}
            status={null}
            savedName={null}
            error={errors['cache.purgeTokenEnv']}
            help="This installation has a cache in front of its websites. Without a purge token, the cache is not refreshed after publishing, so visitors may see the previous version of a page until its cached copy expires. Enter the NAME of the environment variable that holds the token; never the token itself."
          />
        </div>
      ) : null}
      <CheckRow
        label="Check storage access"
        what="Read-only: credentials present, bucket reachable, binding. Nothing is written and no bucket is created."
        checkKey="storage-access"
        draft={draft}
        site={site}
        busy={busy}
        onRun={() => onCheck('storage-access')}
        testId="setup-check-storage"
      />
    </>
  );
}

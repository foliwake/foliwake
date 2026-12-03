import { Lock } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';

import { useApp, type SaveOutcome, splitFieldErrors } from '../app-context';
import type { SiteView } from '../api/types';
import { ExternalChangeNotice, SaveRow, SavedBanner, SiteSavedNotice } from '../components/save';
import { GeneratedAddresses, HostingDomainsForm, useAddressPreview } from './addresses-managed';
import type { FieldErrors } from '../forms/schema';
import { parseHosts, siteFieldErrors, urlError } from '../validation';
import { ProblemNotice } from './shared';
import { useSiteForm } from './useSiteForm';

import { CredentialField, FieldError, TextField } from '@/components/fields';
import { ICON } from '@/components/icons';
import { PageHeader } from '@/components/page-header';
import { TitleIcon } from '@/components/title-icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { NativeSelect } from '@/components/ui/native-select';
import { codeBlockClass, disclosureClass, monoClass, panelClass, sectionIntroClass, settingsLayoutClass, sideNoteClass, textButtonClass } from '@/lib/classes';

// An optional text field: empty removes the key from the site entry.
function withOptional(draft: SiteView['raw'], key: 'previewUrl' | 'liveUrl', value: string): SiteView['raw'] {
  const next = { ...draft };
  if (value.trim() === '') delete next[key];
  else next[key] = value.trim();
  return next;
}

// Sets (non-empty) or removes (undefined) one address key of the draft.
function withKey<K extends keyof SiteView['raw']>(draft: SiteView['raw'], key: K, value: SiteView['raw'][K] | undefined): SiteView['raw'] {
  const next = { ...draft };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

export function AddressesScreen({ site }: { site: SiteView }) {
  const app = useApp();
  const managed = Boolean(app.project.addresses);
  const own = (p: string) =>
    p === 'liveHosts' || p.startsWith('liveHosts.') || p === 'liveAliases' || p === 'previewBaseHost' || p === 'previewTokenEnv' || p.startsWith('cache.') || p === 'previewUrl' || p === 'liveUrl' || p === 'branchHostDomain';
  const form = useSiteForm(site, 'Addresses & access', own, (raw) => siteFieldErrors(raw, 'addresses', managed));
  const { draft, setDraft, errors } = form;
  const [hostsText, setHostsText] = useState((draft.liveHosts ?? []).join(', '));
  const [aliasesText, setAliasesText] = useState((draft.liveAliases ?? []).join(', '));
  // Re-read from the file: the derived hosts text follows the new draft.
  useEffect(() => {
    if (form.generation > 0) {
      setHostsText((form.draft.liveHosts ?? []).join(', '));
      setAliasesText((form.draft.liveAliases ?? []).join(', '));
    }
    // Only when the draft was replaced from the file.
  }, [form.generation]); // eslint-disable-line react-hooks/exhaustive-deps
  const token = site.previewToken;
  // The server resolves the draft (the browser never builds managed addresses itself).
  const preview = useAddressPreview(site.id, draft, managed || Boolean(site.addresses));
  const shown = preview.addresses ?? (JSON.stringify(draft) === JSON.stringify(site.raw) ? (site.addresses ?? null) : null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(site.raw);
  const overrides = ['liveHosts', 'liveAliases', 'liveUrl', 'previewBaseHost', 'previewUrl', 'branchHostDomain'].filter((k) => Object.hasOwn(draft, k));
  const branchChoice = draft.branchHostDomain === null ? 'off' : typeof draft.branchHostDomain === 'string' ? 'custom' : 'managed';
  const branchHelp = shown?.branchUrlPattern
    ? `Branch code is shown on ${shown.branchUrlPattern} and on a collision-safe label below the preview host (<label>.${shown.previewBaseHost}).`
    : 'Branch code — the default branch included — is shown only on a collision-safe label below it (<label>.<this host>).';

  const liveHostsField = (label: string, required: boolean, help: string) => (
    <TextField
      label={label}
      name="liveHosts"
      value={hostsText}
      onChange={(text) => {
        setHostsText(text);
        const hosts = parseHosts(text);
        setDraft((d) => withKey(d, 'liveHosts', !required && hosts.length === 0 ? undefined : hosts));
      }}
      mono
      required={required}
      error={errors.liveHosts}
      help={help}
    />
  );
  const liveUrlField = (label: string, help: string) => (
    <TextField
      label={label}
      name="liveUrl"
      value={draft.liveUrl ?? ''}
      onChange={(v) => setDraft((d) => withOptional(d, 'liveUrl', v))}
      mono
      placeholder="https://www.example.com"
      error={errors.liveUrl}
      help={help}
    />
  );
  const previewHostField = (label: string, required: boolean, help: string) => (
    <TextField
      label={label}
      name="previewBaseHost"
      value={draft.previewBaseHost ?? ''}
      onChange={(v) => {
        const host = v.trim().toLowerCase();
        setDraft((d) => withKey(d, 'previewBaseHost', !required && host === '' ? undefined : host));
      }}
      mono
      required={required}
      error={errors.previewBaseHost}
      help={help}
    />
  );
  const previewUrlField = (label: string, help: string) => (
    <TextField
      label={label}
      name="previewUrl"
      value={draft.previewUrl ?? ''}
      onChange={(v) => setDraft((d) => withOptional(d, 'previewUrl', v))}
      mono
      placeholder="https://preview.example.com"
      error={errors.previewUrl}
      help={help}
    />
  );
  const previewUrlHelp =
    'The public address of the author preview (http or https, host only — no path, query or credentials). It must reach the plain preview host: a branch preview host (<label>.<preview host>, <branch>--<site>.<domain>, <label>.localhost) is refused, and a CDN or alias must forward to the plain preview host — Foliwake cannot verify what an external address forwards to.';

  return (
    <>
      <PageHeader title="Addresses & access" description="Where visitors arrive and collaborators review changes." />
      <ProblemNotice site={site} />
      <SiteSavedNotice siteId={site.id} />
      <div className={settingsLayoutClass}>
        <div className="grid gap-4">
          <form className={panelClass} onSubmit={(e) => void form.submit(e)} noValidate aria-label="Site addresses">
            {form.externalChange && form.outcome?.kind !== 'conflict' ? <ExternalChangeNotice onReread={form.reload} /> : null}
            {managed || site.addresses ? <GeneratedAddresses addresses={shown} title={dirty ? 'Addresses after saving' : 'Generated addresses'} pending={preview.pending} /> : null}
            {managed ? (
              <>
                <p className={sectionIntroClass} data-testid="managed-intro">
                  Derived from the site ID <span className={monoClass}>{site.id}</span> and the hosting domains below. Nothing to type for a standard site; use
                  Advanced only for a custom domain or an unusual proxy.
                </p>
                <details className={disclosureClass} open={overrides.length > 0} data-testid="address-advanced">
                  <summary>Advanced: custom domains and overrides{overrides.length ? ` (${overrides.length} set)` : ''}</summary>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h3>Live</h3>
                    {Object.hasOwn(draft, 'liveHosts') || Object.hasOwn(draft, 'liveUrl') ? (
                      <button
                        type="button"
                        className={textButtonClass}
                        data-testid="reset-live"
                        onClick={() => {
                          setHostsText('');
                          setDraft((d) => withKey(withKey(d, 'liveHosts', undefined), 'liveUrl', undefined));
                        }}
                      >
                        Reset live to managed
                      </button>
                    ) : null}
                  </div>
                  {liveHostsField('Custom live hosts', false, 'Leave empty for the managed live host. Set to serve this site on your own domain(s) instead (comma-separated); the managed live host is then not used.')}
                  {!Object.hasOwn(draft, 'liveHosts') ? (
                    <TextField
                      label="Extra live aliases"
                      name="liveAliases"
                      value={aliasesText}
                      onChange={(text) => {
                        setAliasesText(text);
                        const hosts = parseHosts(text);
                        setDraft((d) => withKey(d, 'liveAliases', hosts.length ? hosts : undefined));
                      }}
                      mono
                      error={errors.liveAliases}
                      help="Additional host names served as live besides the managed host (e.g. demo.example.com). Each must be unique across all sites."
                    />
                  ) : null}
                  {liveUrlField('Public live address override', 'Leave empty to use the generated address (with a custom live host, empty means no live links). Set only when visitors use a different address, e.g. a CDN.')}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h3>Preview</h3>
                    {Object.hasOwn(draft, 'previewBaseHost') || Object.hasOwn(draft, 'previewUrl') || Object.hasOwn(draft, 'branchHostDomain') ? (
                      <button
                        type="button"
                        className={textButtonClass}
                        data-testid="reset-preview"
                        onClick={() => setDraft((d) => withKey(withKey(withKey(d, 'previewBaseHost', undefined), 'previewUrl', undefined), 'branchHostDomain', undefined))}
                      >
                        Reset preview to managed
                      </button>
                    ) : null}
                  </div>
                  {previewHostField('Custom preview host', false, `Leave empty for the managed preview host. A custom preview host turns off managed branch hosts. ${branchHelp}`)}
                  {previewUrlField('Public preview address override', `Leave empty to use the generated address. ${previewUrlHelp}`)}
                  <div className="grid gap-1.5">
                    <label className="text-sm font-medium" htmlFor="branch-hosts">
                      Branch preview hosts
                    </label>
                    <NativeSelect
                      className="w-full"
                      id="branch-hosts"
                      value={branchChoice}
                      onChange={(e) => {
                        const v = e.target.value;
                        setDraft((d) => withKey(d, 'branchHostDomain', v === 'off' ? null : v === 'custom' ? (app.project.addresses?.previewDomain ?? '') : undefined));
                      }}
                    >
                      <option value="managed">Managed (&lt;branch&gt;--{site.id}.{app.project.addresses?.previewDomain})</option>
                      <option value="off">Off</option>
                      <option value="custom">Custom domain</option>
                    </NativeSelect>
                    {errors.branchHostDomain && branchChoice !== 'custom' ? <FieldError>{errors.branchHostDomain}</FieldError> : null}
                    <small className="text-muted-foreground block text-xs">
                      Site IDs longer than 12 characters cannot have &lt;branch&gt;--&lt;site&gt; hosts (one DNS label); turn them off for such a site.
                    </small>
                  </div>
                  {branchChoice === 'custom' ? (
                    <TextField
                      label="Branch host domain"
                      name="branchHostDomain"
                      value={typeof draft.branchHostDomain === 'string' ? draft.branchHostDomain : ''}
                      onChange={(v) => setDraft((d) => withKey(d, 'branchHostDomain', v.trim().toLowerCase()))}
                      mono
                      error={errors.branchHostDomain}
                      help="Branch previews are served on <branch>--<site>.<this domain>."
                    />
                  ) : null}
                </details>
              </>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="flex items-center gap-2">
                    <TitleIcon icon={ICON.live} />
                    Live
                  </h2>
                  <Badge variant="neutral">Visitors</Badge>
                </div>
                {liveHostsField('Live hosts', true, 'Hostnames only, separated by commas. Saving does not configure DNS or issue a certificate.')}
                {liveUrlField('Public live address', 'Optional. The address visitors use (http or https, host only — no path, query or credentials). Used for the “Open live” links on Pages.')}
                <hr />
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="flex items-center gap-2">
                    <TitleIcon icon={ICON.preview} />
                    Preview
                  </h2>
                </div>
                {previewHostField('Preview base host', true, `The author preview: draft content with the code it was prepared against (what Publish puts live). ${branchHelp}`)}
                {previewUrlField('Public preview address', `Optional. ${previewUrlHelp} Without it, review links are shown only for a local preview host under localhost.`)}
              </>
            )}
            <hr />
            <h2 className="flex items-center gap-2">
              <TitleIcon icon={ICON.access} />
              Access
            </h2>
            <CredentialField
              label="Preview token variable"
              name="previewTokenEnv"
              value={draft.previewTokenEnv ?? ''}
              onChange={(v) => setDraft((d) => ({ ...d, previewTokenEnv: v || undefined }) as typeof d)}
              status={token?.status ?? null}
              savedName={token?.env ?? null}
              error={errors.previewTokenEnv}
              help="Separate from the dashboard’s admin credential. Environment-variable name only."
            />
            <Alert variant="info" data-testid="preview-protection">
              <Lock aria-hidden="true" />
              <AlertDescription>
                <p>
                  {!token ? (
                    <>
                      <strong>No preview password configured.</strong> The preview listener does not ask for one; without it, `foliwake serve` serves the
                      preview on this machine only (loopback).
                    </>
                  ) : (
                    <>
                      <strong>Preview password configured</strong> (variable <span className={monoClass}>{token.env}</span>). When `foliwake serve` runs with
                      that variable, the preview listener asks for it (user name “preview”).
                    </>
                  )}{' '}
                  Protection of a public preview address is not verified by Foliwake; access may also be controlled by the CDN or your sign-in system. Drafts
                  never appear on live addresses. A “live” address is not necessarily public either: a gateway may protect it with a password.
                </p>
              </AlertDescription>
            </Alert>
            <hr />
            <h2 className="flex items-center gap-2">
              <TitleIcon icon={ICON.credentials} />
              Cache purge
            </h2>
            <CredentialField
              label="Purge token variable"
              name="cache.purgeTokenEnv"
              value={draft.cache?.purgeTokenEnv ?? ''}
              onChange={(v) => setDraft((d) => ({ ...d, cache: v ? { ...d.cache, purgeTokenEnv: v } : undefined }) as typeof d)}
              status={site.credentials.purgeToken?.status ?? null}
              savedName={site.credentials.purgeToken?.env ?? null}
              error={errors['cache.purgeTokenEnv']}
              help="Used by the local cache for site-scoped invalidation after publish. Environment-variable name only."
            />
            {shown?.remoteConfigExample ? (
              <details className={disclosureClass} data-testid="remote-example">
                <summary>Remote development: foliwake.remote.json for this site</summary>
                <pre className={codeBlockClass}>{JSON.stringify(shown.remoteConfigExample, null, 2)}</pre>
                <small className="text-muted-foreground block text-xs">
                  Commit it in the frontend repository; it holds only variable names. Add a gateway password by hand if the site has one.
                </small>
              </details>
            ) : null}
            <SaveRow outcome={form.outcome} busy={form.busy} onReload={form.reload} otherProblems={form.otherProblems} />
          </form>
          <HostingDomainsForm />
          <SharedSettingsForm />
        </div>
        <aside className={sideNoteClass}>
          <h3>Three separate doors</h3>
          <p>
            <strong>Live</strong> is for visitors.
          </p>
          <p>
            <strong>Preview</strong> is where frontend developers and content editors meet.
          </p>
          <p>
            <strong>Admin</strong> manages configuration on its own local listener.
          </p>
          <hr />
          <h3>Addresses are configuration</h3>
          <p>A saved address is not proof that DNS, TLS or the service is ready. Apply service changes explicitly: restart serve, regenerate the gateway and cache configuration.</p>
        </aside>
      </div>
    </>
  );
}

function SharedSettingsForm() {
  const app = useApp();
  const { project } = app;
  const [livePort, setLivePort] = useState(String(project.listeners.livePort ?? 8080));
  const [previewPort, setPreviewPort] = useState(String(project.listeners.previewPort ?? 8081));
  const [cacheUrl, setCacheUrl] = useState(project.cacheUrl);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const notice = app.saved['*shared'];

  const port = (text: string, label: string) => {
    const n = Number(text);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? undefined : `${label} must be a port number between 1 and 65535.`;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setOutcome(null);
    const client: FieldErrors = {};
    const a = port(livePort, 'Live origin port');
    if (a) client['listeners.livePort'] = a;
    const b = port(previewPort, 'Preview origin port');
    if (b) client['listeners.previewPort'] = b;
    if (!a && !b && livePort === previewPort) client['listeners.previewPort'] = 'Live and preview listeners need different ports.';
    const c = urlError(cacheUrl, 'Cache address');
    if (c) client['cache.url'] = c;
    setErrors(client);
    if (Object.keys(client).length > 0) {
      setOutcome({ kind: 'invalid', fields: client, problems: [] });
      return;
    }
    setBusy(true);
    const result = await app.saveShared({ listeners: { livePort: Number(livePort), previewPort: Number(previewPort) }, cache: { url: cacheUrl } });
    setBusy(false);
    if (result.kind === 'invalid') setErrors(result.fields);
    if (result.kind !== 'saved') setOutcome(result);
  };
  const { other } = splitFieldErrors(errors, '', (p) => p.startsWith('listeners.') || p === 'cache.url');

  return (
    <form className={panelClass} onSubmit={(e) => void submit(e)} noValidate aria-label="Shared services">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2">
          <TitleIcon icon={ICON.installation} />
          Shared services
        </h2>
        <Badge variant="warning">All sites</Badge>
      </div>
      <p className={sectionIntroClass} data-testid="shared-affects">
        These settings are shared by every site in this file: <strong>{project.sites.map((s) => s.id).join(', ') || 'none yet'}</strong>. Host and port are separate
        settings.
      </p>
      {notice ? <SavedBanner notice={notice} onDismiss={() => app.dismissSaved('*shared')} /> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Live origin port" name="listeners.livePort" type="number" value={livePort} onChange={setLivePort} min={1} max={65535} error={errors['listeners.livePort']} />
        <TextField label="Preview origin port" name="listeners.previewPort" type="number" value={previewPort} onChange={setPreviewPort} min={1} max={65535} error={errors['listeners.previewPort']} />
      </div>
      <TextField
        label="Cache address"
        name="cache.url"
        value={cacheUrl}
        onChange={setCacheUrl}
        mono
        error={errors['cache.url']}
        help="The local cache (Varnish) in front of the live origin. Changing it requires regenerating the cache configuration."
      />
      <SaveRow
        outcome={outcome}
        busy={busy}
        onReload={() => void app.reloadAll()}
        otherProblems={other}
        label="Save shared settings"
        scope="Changes every site’s listeners. Running services keep their settings until restarted."
        disabled={!project.revision}
      />
    </form>
  );
}

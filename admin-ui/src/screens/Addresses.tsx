import { Lock } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';

import { useApp, type SaveOutcome, splitFieldErrors } from '../app-context';
import type { SiteView } from '../api/types';
import { ExternalChangeNotice, SaveRow, SavedBanner } from '../components/save';
import { INSTALLATION_SITES_HASH } from '../routes';
import { GeneratedAddresses, useAddressPreview } from './addresses-managed';
import type { FieldErrors } from '../forms/schema';
import { parseHosts, siteFieldErrors, urlError } from '../validation';

import { InlineSaved } from '../components/inline-saved';
import { useSiteForm } from './useSiteForm';

import { CredentialField, FieldError, TextField } from '@/components/fields';
import { ICON } from '@/components/icons';

import { TitleIcon } from '@/components/title-icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { NativeSelect } from '@/components/ui/native-select';
import { codeBlockClass, disclosureClass, linkClass, monoClass, panelClass, sectionIntroClass, textButtonClass } from '@/lib/classes';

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
    : 'Branch code is shown on a label below this host (<label>.<this host>).';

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
    'The address reviewers use: http or https, host only. It must reach the plain preview host, not a branch preview host.';

  return (
    <>
      <div className="grid gap-4">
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
                {liveUrlField('Public live address', 'Optional. The address visitors use: http or https, host only.')}
                <hr />
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="flex items-center gap-2">
                    <TitleIcon icon={ICON.preview} />
                    Preview
                  </h2>
                </div>
                {previewHostField('Preview base host', true, `Where authors review what Publish puts live. ${branchHelp}`)}
                {previewUrlField('Public preview address', `Optional. ${previewUrlHelp}`)}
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
            <p className="text-muted-foreground text-sm" data-testid="preview-protection">
              {token ? (
                <>
                  <strong className="text-foreground">Preview password configured (variable {token.env}).</strong> The preview asks for it (user
                  “preview”).
                </>
              ) : (
                <>
                  <strong className="text-foreground">No preview password configured.</strong> Without one, the preview is served on this machine
                  only.
                </>
              )}{' '}
              Show it on the Preview token tab.
            </p>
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
            <SaveRow
              outcome={form.outcome}
              busy={form.busy}
              onReload={form.reload}
              otherProblems={form.otherProblems}
              label="Save addresses"
              compact
              aside={<InlineSaved siteId={site.id} what="Addresses & access" />}
            />
          </form>
          <p className="text-muted-foreground text-sm" data-testid="shared-link">
            Host domains and ports are shared by all sites:{' '}
            <a className={linkClass} href={INSTALLATION_SITES_HASH}>
              Installation › Sites
            </a>
            .
          </p>
        </div>
      </div>
    </>
  );
}

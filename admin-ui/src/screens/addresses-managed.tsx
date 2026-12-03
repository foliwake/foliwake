// Managed site addresses in the dashboard (src/sites/addresses.ts is the one
// resolver; the browser never builds a managed host or URL itself): the
// read-only generated addresses of a site draft, and the installation-level
// hosting domains with their before/after impact on every site.
import { useEffect, useRef, useState } from 'react';

import { useApp } from '../app-context';
import type { AddressDefaults, AddressPreviewResponse, RawSiteConfig, ResolvedAddresses, SaveResponse, SiteAddresses, SiteImpact } from '../api/types';
import { ApiError } from '../api/client';
import { CopyButton } from '../components/copy-button';
import { SavedBanner } from '../components/save';
import { HOST } from '../validation';

import { ErrorSummary, TextField } from '@/components/fields';
import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { TitleIcon } from '@/components/title-icon';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { monoClass, panelClass, reviewListClass, sectionIntroClass } from '@/lib/classes';

/** The server's resolution of a site draft (debounced); null while unknown or when the draft is invalid. */
export function useAddressPreview(siteId: string | null, draft: RawSiteConfig | null, enabled = true): { addresses: SiteAddresses | null; problems: string[]; fields: Record<string, string>; pending: boolean } {
  const { api } = useApp();
  const [state, setState] = useState<{ addresses: SiteAddresses | null; problems: string[]; fields: Record<string, string>; pending: boolean }>({ addresses: null, problems: [], fields: {}, pending: false });
  const key = JSON.stringify(draft);
  const seq = useRef(0);
  useEffect(() => {
    if (!enabled || !draft || !draft.id) return undefined;
    const mine = ++seq.current;
    setState((s) => ({ ...s, pending: true }));
    const timer = setTimeout(() => {
      api.previewAddresses({ ...(siteId ? { siteId } : {}), site: draft }).then(
        (r: AddressPreviewResponse) => {
          if (mine === seq.current) setState({ addresses: r.site, problems: r.problems, fields: r.fields, pending: false });
        },
        () => {
          if (mine === seq.current) setState({ addresses: null, problems: [], fields: {}, pending: false });
        },
      );
    }, 250);
    return () => clearTimeout(timer);
    // `key` stands for the draft's content.
  }, [api, siteId, key, enabled]); // eslint-disable-line react-hooks/exhaustive-deps
  return state;
}

const MODE_TEXT = { managed: 'Managed', custom: 'Custom', off: 'Off' } as const;
function ModeBadge({ mode }: { mode: 'managed' | 'custom' | 'off' }) {
  return <Badge variant={mode === 'managed' ? 'info' : mode === 'custom' ? 'warning' : 'neutral'}>{MODE_TEXT[mode]}</Badge>;
}

function AddressRow({ label, value, mode, testId, note }: { label: string; value: string | null; mode: 'managed' | 'custom' | 'off'; testId: string; note?: string }) {
  return (
    <div>
      <dt>
        {label} <ModeBadge mode={mode} />
      </dt>
      <dd>
        {value ? (
          <>
            <span className={monoClass} data-testid={testId}>
              {value}
            </span>{' '}
            <CopyButton text={value} label={label} />
          </>
        ) : (
          <span className="text-muted-foreground" data-testid={testId}>
            {note ?? 'Not set'}
          </span>
        )}
      </dd>
    </div>
  );
}

/** Read-only, copyable generated addresses of a site (live, author preview, an example branch URL). */
export function GeneratedAddresses({ addresses, title = 'Generated addresses', pending = false }: { addresses: SiteAddresses | null; title?: string; pending?: boolean }) {
  return (
    <section className="grid gap-3 rounded-lg border p-4" data-testid="generated-addresses" aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2>{title}</h2>
        {pending ? <span className="text-muted-foreground">Updating…</span> : null}
      </div>
      {!addresses ? (
        <p className="text-muted-foreground">The addresses cannot be resolved until the problems below are fixed.</p>
      ) : (
        <dl className={reviewListClass}>
          <AddressRow label="Live" value={addresses.liveUrl} mode={addresses.mode.live} testId="generated-live" note={`Hosts ${addresses.liveHosts.join(', ')} — no public address set`} />
          {addresses.liveHosts.length > 1 ? (
            <div>
              <dt>Live aliases</dt>
              <dd className={monoClass} data-testid="generated-aliases">
                {addresses.liveHosts.slice(1).join(', ')}
              </dd>
            </div>
          ) : null}
          <AddressRow label="Author preview" value={addresses.previewUrl} mode={addresses.mode.preview} testId="generated-preview" note={`Host ${addresses.previewBaseHost} — no public address set`} />
          <AddressRow label="Branch preview (example)" value={addresses.branchUrlExample} mode={addresses.mode.branch} testId="generated-branch" note="No site-qualified branch hosts" />
          {addresses.historyUrlPattern ? (
            <div>
              <dt>History (not deployed)</dt>
              <dd className={monoClass} data-testid="generated-history">
                {addresses.historyUrlPattern}
              </dd>
            </div>
          ) : null}
          {addresses.branchUrlPattern ? (
            <div>
              <dt>Branch pattern</dt>
              <dd className={monoClass} data-testid="generated-branch-pattern">
                {addresses.branchUrlPattern}
              </dd>
            </div>
          ) : null}
        </dl>
      )}
      <p className="text-muted-foreground block text-xs">
        Generated configuration only. Foliwake does not create DNS records, issue certificates or change the gateway, and does not check that these addresses are reachable or
        how they are protected (a live address may still require a password at the gateway).
      </p>
    </section>
  );
}

// ------------------------------------------------------------------ hosting domains (installation level)

function Impact({ impact }: { impact: SiteImpact[] }) {
  const show = (a: ResolvedAddresses | null) => (a ? `${a.liveUrl ?? a.liveHosts.join(', ')} · ${a.previewUrl ?? a.previewBaseHost}` : '—');
  return (
    <div className="rounded-lg border" data-testid="address-impact">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Site</TableHead>
            <TableHead>Now</TableHead>
            <TableHead>After saving</TableHead>
            <TableHead>Effect</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {impact.map((i) => (
            <TableRow key={i.id} data-testid={`impact-${i.id}`}>
              <TableCell>{i.id}</TableCell>
              <TableCell className={monoClass}>{show(i.before)}</TableCell>
              <TableCell className={monoClass}>{show(i.after)}</TableCell>
              <TableCell>
                {i.after === null ? (
                  <Badge variant="warning">Cannot resolve</Badge>
                ) : i.changed.length ? (
                  <Badge variant="warning">Changes: {i.changed.join(', ')}</Badge>
                ) : (
                  <Badge variant="neutral">Unchanged</Badge>
                )}
                {i.overrides.length ? <small className="text-muted-foreground block text-xs">Keeps its explicit {i.overrides.join(', ')}</small> : null}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

// The last save's response survives the remount that follows the reload of a new revision.
let lastSaved: SaveResponse | null = null;

/** Installation hosting domains: review the impact on every site, confirm, save. */
export function HostingDomainsForm() {
  const app = useApp();
  const { project, api } = app;
  const current = project.addresses ?? null;
  const [liveDomain, setLiveDomain] = useState(current?.liveDomain ?? '');
  const [previewDomain, setPreviewDomain] = useState(current?.previewDomain ?? '');
  const [scheme, setScheme] = useState<'https' | 'http'>(current?.scheme ?? 'https');
  const [review, setReview] = useState<AddressPreviewResponse | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSavedState] = useState<SaveResponse | null>(lastSaved);
  const setSaved = (r: SaveResponse | null) => {
    lastSaved = r;
    setSavedState(r);
  };
  const [busy, setBusy] = useState(false);

  // historyDomain is not edited here; it is kept as in the file.
  const candidate = (): AddressDefaults | null =>
    liveDomain.trim() === '' && previewDomain.trim() === ''
      ? null
      : { liveDomain: liveDomain.trim().toLowerCase(), previewDomain: previewDomain.trim().toLowerCase(), scheme, ...(current?.historyDomain ? { historyDomain: current.historyDomain } : {}) };
  const reset = () => {
    setReview(null);
    setConfirmed(false);
    setProblem(null);
  };
  const clientErrors = (c: AddressDefaults | null): Record<string, string> => {
    if (!c) return {};
    const e: Record<string, string> = {};
    if (!HOST.test(c.liveDomain)) e['addresses.liveDomain'] = 'Enter a host name without scheme or port, e.g. live.example.com.';
    if (!HOST.test(c.previewDomain)) e['addresses.previewDomain'] = 'Enter a host name without scheme or port, e.g. preview.example.com.';
    return e;
  };

  const runReview = async () => {
    reset();
    const c = candidate();
    const e = clientErrors(c);
    setErrors(e);
    if (Object.keys(e).length) return;
    try {
      const r = await api.previewAddresses({ addresses: c });
      setReview(r);
      setErrors(r.fields);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The impact could not be computed.');
    }
  };

  const changedSites = review?.sites.filter((s) => s.changed.length > 0) ?? [];
  const save = async () => {
    if (!project.revision || !review) return;
    setBusy(true);
    setProblem(null);
    try {
      const response = await api.updateAddresses(project.revision, candidate(), confirmed);
      setSaved(response);
      reset();
      await app.reloadAll();
    } catch (error) {
      if (error instanceof ApiError) {
        setErrors(error.fields);
        setProblem(error.message);
      } else setProblem(error instanceof Error ? error.message : 'Saving failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={panelClass} aria-label="Hosting domains" data-testid="hosting-domains">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2">
          <TitleIcon icon={ICON.installation} />
          Hosting domains
        </h2>
        <Badge variant="warning">All sites</Badge>
      </div>
      <p className={sectionIntroClass}>
        Entered once for this installation. Each site without its own host gets{' '}
        <span className={monoClass}>https://&lt;site&gt;.&lt;live domain&gt;</span>,{' '}
        <span className={monoClass}>https://&lt;site&gt;.&lt;preview domain&gt;</span> and branch previews{' '}
        <span className={monoClass}>https://&lt;branch&gt;--&lt;site&gt;.&lt;preview domain&gt;</span>.
        {current ? null : ' Not configured: every site sets its own hosts below.'}
      </p>
      {saved ? <SavedBanner notice={{ response: saved, what: 'Hosting domains' }} onDismiss={() => setSaved(null)} /> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Live domain" name="addresses.liveDomain" value={liveDomain} onChange={(v) => (setLiveDomain(v), reset())} mono placeholder="live.example.com" error={errors['addresses.liveDomain']} />
        <TextField label="Preview domain" name="addresses.previewDomain" value={previewDomain} onChange={(v) => (setPreviewDomain(v), reset())} mono placeholder="preview.example.com" error={errors['addresses.previewDomain']} />
      </div>
      <div className="grid gap-1.5">
        <label className="text-sm font-medium" htmlFor="addresses-scheme">
          Public scheme
        </label>
        <NativeSelect id="addresses-scheme" value={scheme} onChange={(e) => (setScheme(e.target.value === 'http' ? 'http' : 'https'), reset())}>
          <option value="https">https</option>
          <option value="http">http</option>
        </NativeSelect>
        <small className="text-muted-foreground block text-xs">
          Used for generated links. Domains under localhost get local links with the listener port instead.
        </small>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={() => void runReview()} disabled={!project.revision}>
          Review impact
        </button>
      </div>
      {problem ? <ErrorSummary title="Not saved." problems={[problem]} /> : null}
      {review ? (
        <>
          {review.problems.length || !review.valid ? <ErrorSummary title="With these domains the configuration is not valid:" problems={[...review.problems, ...Object.values(review.fields)]} /> : null}
          <Impact impact={review.sites} />
          {changedSites.length > 0 ? (
            <div className="flex items-start gap-2.5">
              <Checkbox id="addresses-confirm" className="mt-0.5" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
              <div className="grid gap-1">
                <label className="text-sm font-medium" htmlFor="addresses-confirm">
                  Change the addresses of {changedSites.map((s) => s.id).join(', ')}
                </label>
                <small className="text-muted-foreground block text-xs">
                  Foliwake will not create DNS records, issue certificates, update the gateway, redirect the old names or purge cached pages. Restart serve and regenerate the
                  gateway and cache configuration after saving.
                </small>
              </div>
            </div>
          ) : (
            <Note title="No site address changes.">Every site keeps its current addresses.</Note>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-4">
            <span className="text-muted-foreground mr-auto text-sm">Saving writes the configuration file only.</span>
            <button
              type="button"
              className={buttonVariants()}
              onClick={() => void save()}
              disabled={busy || !review.valid || (changedSites.length > 0 && !confirmed)}
            >
              Save hosting domains
            </button>
          </div>
        </>
      ) : null}
    </section>
  );
}

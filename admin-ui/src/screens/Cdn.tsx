// Delivery / CDN: inspection only. Lists
// the providers from `GET /api/cdn-providers` with what this site configures;
// Cloudflare has a read-only Check (cdn-cloudflare.tsx). Providers without an
// adapter are named once ("Planned providers") and offer no control.
import { ArrowRight } from 'lucide-react';

import { useApp } from '../app-context';
import type { CdnProvider, CdnProviderId, CdnProvidersView, SiteView } from '../api/types';
import { siteHash } from '../routes';
import { CloudflareDetails } from './cdn-cloudflare';
import { CacheRefreshWarning, ProblemNotice } from './shared';

import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { PageHeader } from '@/components/page-header';
import { TitleIcon } from '@/components/title-icon';
import { Badge } from '@/components/ui/badge';
import { linkClass, monoClass, panelClass, reviewListClass, sectionIntroClass, settingsLayoutClass, sideNoteClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const STATE_TEXT: Record<string, string> = {
  'not-configured': 'not configured',
  'configured-not-verified': 'configured, not verified',
  verified: 'connection checked',
  'check-failed': 'check failed',
};

/** The caches this site's publications purge (several: a purger set); older servers name one for all sites. */
function cachesOf(cdn: CdnProvidersView, siteId: string): CdnProviderId[] {
  const perSite = cdn.sites?.[siteId]?.caches;
  if (perSite) return perSite;
  return cdn.current !== 'none' ? [cdn.current] : [];
}

/**
 * The connection state shown in the summary: Varnish's own inspection when it is the only cache;
 * otherwise any configured cache is "configured, not verified".
 */
function summaryState(used: CdnProvider[], varnish: CdnProvider | undefined): string | undefined {
  const onlyVarnish = used.length === 1 && used[0]?.id === 'local-varnish';
  if (onlyVarnish) return varnish?.inspection?.state;
  if (used.length > 0) return 'configured-not-verified';
  return undefined;
}

/** The summary line: the caches in use and their connection state. */
function summaryText(used: CdnProvider[], varnish: CdnProvider | undefined): string {
  if (used.length === 0) return 'None (direct origin)';
  const state = summaryState(used, varnish);
  const stateText = state ? STATE_TEXT[state] : 'current configuration';
  return `${used.map((p) => p.displayName).join(' + ')} — ${stateText}`;
}

interface ProviderBadgeProps {
  provider: CdnProvider;
  /** The caches this site's publications purge. */
  caches: CdnProviderId[];
  /** Whether the site purges any cache the server lists. */
  enabled: boolean;
}

/** The badge of one provider card: whether this site's publications purge it. */
function ProviderBadge({ provider, caches, enabled }: ProviderBadgeProps) {
  if (provider.id === 'none') {
    return enabled ? <Badge variant="neutral">Available</Badge> : <Badge variant="good">Current</Badge>;
  }
  if (caches.includes(provider.id)) {
    return <Badge variant="good">{caches.length > 1 ? 'Current (one of several)' : 'Current'}</Badge>;
  }
  if (provider.id === 'cloudflare') return <Badge variant="neutral">Not configured</Badge>;
  if (provider.status === 'available') return <Badge variant="neutral">Available</Badge>;
  return <Badge variant="warning">Unavailable</Badge>;
}

export function CdnScreen({ site }: { site: SiteView }) {
  const { cdn, project } = useApp();
  const caches = cachesOf(cdn, site.id);
  const used = cdn.providers.filter((p) => caches.includes(p.id));
  const enabled = used.length > 0;
  const varnish = cdn.providers.find((p) => p.id === 'local-varnish');
  const purgeTokens = varnish?.inspection?.purgeTokens;
  const purge = purgeTokens ? (purgeTokens[site.id] ?? null) : site.credentials.purgeToken;
  const cloudflare = cdn.providers.find((p) => p.id === 'cloudflare')?.cloudflare?.sites[site.id];
  const usedNames = used.map((p) => p.displayName).join(' + ');
  return (
    <>
      <PageHeader title="Delivery &amp; cache" description="The cache in front of Foliwake’s live origin. Separate from publication storage." />
      <ProblemNotice site={site} />
      <CacheRefreshWarning site={site} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
        <div className="grid gap-0.5">
          <strong data-testid="cdn-current">{summaryText(used, varnish)}</strong>
          <span className="text-muted-foreground text-xs">Inspection only. This dashboard does not change CDN settings, DNS or provider configuration.</span>
        </div>
        <Badge variant="neutral">Read-only</Badge>
      </div>
      <div
        className={cn(
          'text-muted-foreground mb-6 flex flex-wrap items-center gap-2 text-xs',
          '[&>div]:bg-card [&>div]:grid [&>div]:rounded-lg [&>div]:border [&>div]:px-3 [&>div]:py-2',
          '[&_strong]:text-foreground [&_strong]:text-sm',
        )}
        aria-label="Visitor request path"
      >
        <div>
          <strong>Visitor</strong>
          <small>{site.addresses?.liveHosts[0] ?? site.raw.liveHosts?.[0]}</small>
        </div>
        <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
        <div className="border-primary/50">
          <strong>{enabled ? usedNames : 'Direct connection'}</strong>
          <small>{enabled ? 'Cache hit: return the stored response' : 'No shared cache'}</small>
        </div>
        <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
        <div>
          <strong>Foliwake origin</strong>
          <small>{enabled ? 'Cache miss: select site & release' : 'Select site & release'}</small>
        </div>
        <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
        <div>
          <strong>Publication storage</strong>
          <small>{site.raw.storage.bucket}</small>
        </div>
      </div>
      <div className={settingsLayoutClass}>
        <div className="grid gap-4">
          <section className={panelClass}>
            <h2 className="flex items-center gap-2">
              <TitleIcon icon={ICON.cache} />
              Providers
            </h2>
            <p className={sectionIntroClass}>
              Publication writes storage and commits the release before requesting invalidation; it never pushes files into the CDN.
            </p>
            <ul className="grid gap-3" data-testid="cdn-providers">
              {cdn.providers.map((p) => (
                <li
                  key={p.id}
                  data-provider={p.id}
                  data-status={p.status}
                  aria-disabled={p.status === 'unavailable' || undefined}
                  className={cn('grid gap-2 rounded-lg border p-4', p.status === 'unavailable' && 'text-muted-foreground opacity-70')}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h3>{p.displayName}</h3>
                    <ProviderBadge provider={p} caches={caches} enabled={enabled} />
                  </div>
                  {p.reason ? <p className="text-muted-foreground">{p.reason}</p> : null}
                  {p.id === 'cloudflare' ? <CloudflareDetails site={site} inspection={cloudflare} /> : null}
                  {p.inspection ? (
                    <dl className={reviewListClass}>
                      {p.inspection.state ? (
                        <div>
                          <dt>Connection</dt>
                          <dd data-testid="cdn-verification">
                            {p.inspection.state === 'verified' ? (
                              <Badge variant="good">Checked OK{p.inspection.checkedAt ? ` at ${p.inspection.checkedAt}` : ''}</Badge>
                            ) : p.inspection.state === 'check-failed' ? (
                              <Badge variant="warning">Check failed</Badge>
                            ) : p.inspection.state === 'configured-not-verified' ? (
                              <>
                                <Badge variant="neutral">Configured, not verified</Badge> A cache address or purge-token name in the file does not prove Varnish
                                is running or reachable.
                              </>
                            ) : (
                              <Badge variant="neutral">Not configured</Badge>
                            )}
                          </dd>
                        </div>
                      ) : null}
                      <div>
                        <dt>Cache address</dt>
                        <dd className={monoClass}>{p.inspection.cacheUrl}</dd>
                      </div>
                      <div>
                        <dt>Purge token</dt>
                        <dd>
                          {purge ? (
                            <>
                              <code>{purge.env}</code>{' '}
                              {purge.status === 'set' ? <Badge variant="good">Variable set</Badge> : <Badge variant="warning">Variable missing</Badge>}
                            </>
                          ) : site.cachePurgeToken === 'generated-file' ? (
                            'Generated by pnpm cache:up in this website’s state folder'
                          ) : (
                            'Not configured for this site'
                          )}
                        </dd>
                      </div>
                    </dl>
                  ) : null}
                </li>
              ))}
            </ul>
            {cdn.planned?.length ? (
              <p className="text-muted-foreground text-xs" data-testid="cdn-planned">
                Planned providers: {cdn.planned.map((p) => p.displayName).join(', ')}. No adapter yet.
              </p>
            ) : null}
            <p className="text-muted-foreground text-xs">
              The cache address is a shared setting — edit it in{' '}
              <a className={linkClass} href={siteHash(site.id, 'settings', 'addresses')}>
                Addresses & access
              </a> (currently <code>{project.cacheUrl}</code>).
              After changing it, regenerate the cache configuration with the CLI.
            </p>
          </section>
          <Note title="What Foliwake’s origin sends.">
            These are the headers Foliwake sends; whether a CDN in front of it follows them depends on that CDN’s configuration, which Foliwake does not check. Live
            HTML: <code>Cache-Control: public, max-age=0</code> with <code>CDN-Cache-Control: max-age=300, stale-if-error=86400</code>, and Foliwake asks the configured
            cache to purge a site’s pages after a publication or rollback. Versioned code and media: <code>public, max-age=31536000, immutable</code>. The preview
            listener sends <code>no-store, private</code> on every response, and this admin listener sends <code>no-store</code>.
          </Note>
        </div>
        <aside className={sideNoteClass}>
          <h3>Saved ≠ applied ≠ verified</h3>
          <p>
            A cache named in the file is configured, not verified. Only Cloudflare’s Check contacts a provider:
            it reads the token and the zone and never purges. DNS, certificates and provider settings are not
            managed here.
          </p>
          <hr />
          <h3>The CDN talks to Foliwake</h3>
          <p>Origin requests go to the live origin, not to S3. Keep the public hostname distinct from the origin endpoint.</p>
        </aside>
      </div>
    </>
  );
}

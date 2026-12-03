// "How this site works": content sources (left) and frontend code (right)
// converge into the prepared preview, then explicit review/publication, then
// live. Delivery details name the storage, origin and the cache only when one
// is configured. Shown on Overview (a site-level explanation, kept off Pages). Every node is a link to the screen that acts on it; the preview
// and publish nodes lead to Pages — the diagram never publishes by itself.
import { ArrowRight } from 'lucide-react';

import type { ReleaseView, SiteView } from '../api/types';
import { useApp } from '../app-context';
import { siteHash } from '../routes';
import { pluginName, useTabDisclosure, whenPrepared } from './shared';

import { ICON } from '@/components/icons';
import { SourceIcon } from '@/components/source-icon';
import { disclosureClass, linkClass, panelClass, reviewListClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

type View = Extract<ReleaseView, { available: true }>;

/** A box of the diagram: a link to the screen that acts on that part. */
const nodeClass = cn(
  'bg-card hover:border-primary/60 block w-full rounded-lg border px-3.5 py-2.5 text-left text-xs leading-snug',
  '[&_small]:text-muted-foreground [&_small]:mt-0.5 [&_small]:block [&_small]:wrap-anywhere [&_strong]:flex [&_strong]:items-center [&_strong]:gap-1.5',
  '[&_strong]:text-sm [&_strong]:font-semibold',
);

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}

const CACHE_STATE: Record<string, string> = {
  'not-configured': 'not configured',
  'configured-not-verified': 'configured, not verified',
  verified: 'connection checked',
  'check-failed': 'check failed',
};

/** `release` is null while it is read; an unavailable one says so (with a retry) instead of "not prepared". */
export function SiteDiagram({ site, release, onRetry }: { site: SiteView; release: ReleaseView | null; onRetry: () => void }) {
  const view: View | null = release?.available ? release : null;
  const unknown = release === null ? 'Reading…' : release.available ? null : 'Unknown';
  const { plugins, cdn, project } = useApp();
  const [open, setOpen] = useTabDisclosure(`foliwake:diagram:${site.id}`);
  const [deliveryOpen, setDeliveryOpen] = useTabDisclosure(`foliwake:diagram-delivery:${site.id}`);
  const raw = site.raw;
  const preview = view?.preview ?? null;
  const cache = cdn.current !== 'none' ? cdn.providers.find((p) => p.id === cdn.current) : undefined;
  const liveHosts = site.addresses?.liveHosts ?? raw.liveHosts ?? [];
  const liveBase = view?.links.live.base ?? null;

  return (
    <details
      className={cn(panelClass, 'gap-0 p-0 [&>summary]:cursor-pointer [&>summary]:px-5 [&>summary]:py-4 [&>summary]:font-semibold [&[open]>summary]:border-b')}
      data-testid="site-diagram"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>How this site works</summary>
      <div className="bg-muted/30 grid gap-3 rounded-b-xl p-5">
        {release && !release.available ? (
          <p className="text-warning text-sm" role="status" data-testid="diagram-unavailable">
            The preview state is unavailable: {release.reason}{' '}
            <button type="button" className={textButtonClass} onClick={onRetry}>
              Try again
            </button>
          </p>
        ) : null}
        <div className="grid items-start gap-4 md:grid-cols-2 md:gap-12 [&_h3]:text-muted-foreground [&_h3]:mb-2 [&_h3]:text-xs">
          <div className="flex flex-col gap-2">
            <h3>Content</h3>
            {site.sources.length === 0 ? <p className="text-muted-foreground text-xs">No content source configured.</p> : null}
            {site.sources.map((s) => (
              <a
                key={s.id}
                className={cn(nodeClass, s.states.plugin !== 'installed' && 'bg-warning-surface')}
                href={siteHash(site.id, 'sources', s.id)}
                data-node="source"
              >
                <strong>
                  <SourceIcon source={s} className="text-muted-foreground" />
                  {s.displayName}
                </strong>
                <small>
                  {pluginName(plugins, s.plugin)} · {s.owns.join(', ')}
                  {!s.enabled
                    ? ' · disabled'
                    : s.states.plugin === 'disabled'
                      ? ' · connector disabled by configuration'
                      : s.states.plugin !== 'installed'
                        ? ' · plugin unavailable'
                        : ''}
                </small>
              </a>
            ))}
          </div>
          <div className="[&>p]:text-muted-foreground [&>p]:mt-2 [&>p]:max-w-[40ch] [&>p]:text-xs">
            <h3>Frontend</h3>
            <a className={nodeClass} href={siteHash(site.id, 'frontend')} data-node="frontend">
              <strong>
                <ICON.code className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                Frontend code
              </strong>
              <small>{raw.code.repository ? raw.code.repository.replace(/^https?:\/\//, '') : 'Local code folder'}</small>
              <small data-testid="diagram-branch">Default branch: {raw.code.defaultBranch ?? 'main'}</small>
            </a>
            <p>
              {preview
                ? preview.codeCurrent
                  ? 'Prepared with the same code as live.'
                  : preview.pendingCode
                    ? 'New code waits in the preview for its release; pages published meanwhile go live on the current code.'
                    : 'Live runs different code than the preview was prepared with; update the preview before publishing.'
                : 'Content is prepared with the code live runs. Branch previews are separate.'}
            </p>
          </div>
        </div>
        <svg className="text-muted-foreground/60 hidden h-6 w-full md:block" viewBox="0 0 100 20" preserveAspectRatio="none" aria-hidden="true">
          <path d="M25 0 V8 H75 V0 M50 8 V20" fill="none" stroke="currentColor" strokeWidth="0.6" vectorEffect="non-scaling-stroke" />
        </svg>
        <ol className="grid gap-2 md:grid-cols-[1fr_auto_1fr_auto_1fr] [&>li]:flex [&>li>*]:text-center [&_strong]:justify-center">
          <li>
            <a className={nodeClass} href={siteHash(site.id, 'pages')} data-node="preview">
              <strong>
                <ICON.preview className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                Prepared preview
              </strong>
              <small>{unknown ?? (preview ? `Prepared ${whenPrepared(preview.at)}` : 'Not prepared yet')}</small>
            </a>
          </li>
          <li aria-hidden="true" className="text-muted-foreground items-center justify-center">
            <ArrowRight className="size-5 rotate-90 md:rotate-0" />
          </li>
          <li>
            <a className={nodeClass} href={siteHash(site.id, 'pages')} data-node="publish">
              <strong>
                <ICON.publish className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                Review, then publish
              </strong>
              <small>On Pages: only the pages you select and confirm go live</small>
            </a>
          </li>
          <li aria-hidden="true" className="text-muted-foreground items-center justify-center">
            <ArrowRight className="size-5 rotate-90 md:rotate-0" />
          </li>
          <li>
            {liveBase ? (
              <a className={cn(nodeClass, 'bg-accent')} href={`${liveBase}/`} target="_blank" rel="noopener noreferrer" data-node="live">
                <strong>
                  <ICON.live className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                  Live website
                  <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
                </strong>
                <small>{unknown ?? (view?.live ? `Published ${whenPrepared(view.live.at)}` : 'Nothing published yet')}</small>
              </a>
            ) : (
              <span className={cn(nodeClass, 'bg-accent')} data-node="live">
                <strong>
                  <ICON.live className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                  Live website
                </strong>
                <small>{unknown ?? (view?.live ? `Published ${whenPrepared(view.live.at)}` : liveHosts[0] ?? 'No live address')}</small>
              </span>
            )}
          </li>
        </ol>
        <details
          className={cn(disclosureClass, 'border-t pt-3')}
          data-testid="delivery-details"
          open={deliveryOpen}
          onToggle={(e) => setDeliveryOpen(e.currentTarget.open)}
        >
          <summary>Delivery details</summary>
          <dl className={reviewListClass}>
            <div>
              <dt>Storage</dt>
              <dd>
                <a className={linkClass} href={siteHash(site.id, 'settings', 'storage')}>
                  {hostOf(raw.storage.endpoint)} · bucket {raw.storage.bucket}
                </a>
                <small className="text-muted-foreground block text-xs">Published pages, images and code versions are kept here.</small>
              </dd>
            </div>
            <div>
              <dt>Origin</dt>
              <dd>
                <a className={linkClass} href={siteHash(site.id, 'settings', 'addresses')}>{liveHosts.join(', ') || 'No live address'}</a>
                <small className="text-muted-foreground block text-xs">
                  Served by <code>foliwake serve</code>
                  {project.listeners.livePort ? ` on port ${project.listeners.livePort}` : ''}. A configured address is not proof that DNS or TLS work.
                </small>
              </dd>
            </div>
            <div>
              <dt>Cache</dt>
              <dd data-testid="diagram-cache">
                {cache ? (
                  <>
                    <a className={linkClass} href={siteHash(site.id, 'settings', 'delivery')}>{cache.displayName}</a>
                    {cache.inspection?.state ? ` — ${CACHE_STATE[cache.inspection.state] ?? cache.inspection.state}` : ' — configured, not verified here'}
                  </>
                ) : (
                  <>No cache configured: visitors are served by the origin directly.</>
                )}
              </dd>
            </div>
          </dl>
        </details>
      </div>
    </details>
  );
}

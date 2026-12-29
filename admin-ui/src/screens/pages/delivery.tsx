// The durable delivery state of live (W3 `release.live.delivery`, read from the state database by the
// server): it also covers a reload, an admin restart and a publication made elsewhere (CLI, Drupal).
// `finishing`: a publication of this admin is still running (it finishes its own cache update).
import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import type { LiveDelivery, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { RecoverAction } from '../../recovery/RecoverAction';
import { cacheOf } from '../../recovery/target';
import { siteHash } from '../../routes';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

const code = 'bg-muted rounded px-1 py-0.5 font-mono text-xs';

/** Cache update troubleshooting: the raw reasons, and the command for whoever works on the server. */
export function DeliveryTroubleshooting({ children }: { children?: ReactNode }) {
  return (
    <details className="text-sm" data-testid="delivery-troubleshooting">
      <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer">Troubleshooting</summary>
      <div className="mt-1 grid gap-1">
        {children}
        <p>
          On the server, <code className={code}>foliwake operation recover --wait</code> does the same as «Finish it».
        </p>
      </div>
    </details>
  );
}

export function LiveDeliveryNote({
  site,
  delivery,
  live,
  finishing,
  onSettled,
}: {
  site: SiteView;
  delivery: LiveDelivery | null | undefined;
  live: { release: string; generation: number };
  finishing: boolean;
  /** Reads live again, after a recovery. */
  onSettled: () => void;
}) {
  const cacheConfigured = useApp().cdn.current !== 'none';
  if (!delivery) return null;
  const canPurge = cacheConfigured && site.cachePurgeToken !== 'none';
  const release = `Live version ${live.generation}`;
  const target = cacheOf(live);
  if (delivery.state === 'pending') {
    return (
      <Alert variant="warning" className="mb-4" role="status" data-testid="live-delivery" data-delivery="pending">
        <TriangleAlert aria-hidden="true" />
        <AlertTitle>{release} is published — cache update pending.</AlertTitle>
        <AlertDescription>
          <p>
            Some visitors may briefly see the previous version until it is complete.
            {delivery.lastError ? ' The last update attempt failed (see Troubleshooting).' : ''}
          </p>
          {finishing ? (
            <p className="text-muted-foreground" data-testid="live-delivery-finishing">
              The publication running in this admin finishes the cache update; this note updates when it is complete.
            </p>
          ) : site.cachePurgeToken === 'none' ? (
            // Without a purge token the publisher holds the update (no purger): recovery alone cannot finish it.
            <p data-testid="live-delivery-action">
              This website has no cache purge token, so the update cannot be sent. Set a purge token variable in{' '}
              <a
                className="text-primary underline underline-offset-4"
                href={siteHash(site.id, 'settings', 'addresses')}
              >
                Settings › Addresses &amp; access › Cache purge
              </a>
              ; then you can finish the update here.
            </p>
          ) : (
            <>
              <p data-testid="live-delivery-action">
                No publication of this server is finishing it: it was published elsewhere, or the server restarted. It
                stays recorded.
              </p>
              <RecoverAction siteId={site.id} target={target} onSettled={onSettled} announces={false} />
            </>
          )}
          <DeliveryTroubleshooting>
            {delivery.lastError ? (
              <p className="font-mono text-xs break-words" data-testid="live-delivery-error">
                Last update error: {delivery.lastError}
              </p>
            ) : null}
          </DeliveryTroubleshooting>
        </AlertDescription>
      </Alert>
    );
  }
  if (delivery.state === 'unknown') {
    return (
      <Alert variant="warning" className="mb-4" role="status" data-testid="live-delivery" data-delivery="unknown">
        <TriangleAlert aria-hidden="true" />
        <AlertDescription>
          <p>
            <strong>{release}: the cache update is not recorded in this admin&apos;s state database.</strong> The
            publication itself is live; whether visitors already get it through the cache is not known here.
            {canPurge ? ' Finishing clears every page from the cache once.' : ''}
          </p>
          {canPurge ? <RecoverAction siteId={site.id} target={target} onSettled={onSettled} announces={false} /> : null}
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <p className="text-muted-foreground mb-4 text-xs" data-testid="live-delivery" data-delivery={delivery.state}>
      {delivery.state === 'complete'
        ? `${release}: cache update complete.`
        : cacheConfigured
          ? `${release}: the cache was not updated (no cache purge token was configured for this website when it was published).`
          : `${release}: no cache is configured; nothing to update.`}
    </p>
  );
}

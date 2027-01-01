// The result of a change to live started on this screen (a rollback, an unpublish): running, done
// (the new live version, and whether its cache update is still pending), nothing to do, or refused
// with the reason. The operation itself is in Activity, like every other.
import { CircleCheck, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import type { CoreOperation } from '../../api/core';
import { isActive, isStopped } from '../../operation-state';
import { RecoverAction } from '../../recovery/RecoverAction';
import { refusalText, versionName } from './texts';
import type { LiveChange } from './use-live-change';

import { ICON } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { linkClass } from '@/lib/classes';

const RUNNING: Record<LiveChange['kind'], (what: string) => string> = {
  rollback: (what) => `Making ${what} live again…`,
  offline: () => 'Taking the site offline…',
  unpublish: (what) => `Taking ${what} off live…`,
};

const DONE: Record<LiveChange['kind'], (what: string) => string> = {
  rollback: (what) => `${what[0]?.toUpperCase() ?? ''}${what.slice(1)} is live again`,
  offline: () => 'The site is offline',
  unpublish: (what) => `${what} is off live`,
};

/** `liveUrl`: the site's live address, for «Open live»; null while nothing is live. */
export function LiveChangeResult({
  change,
  liveUrl,
  onDismiss,
  onSettled,
}: {
  change: LiveChange;
  liveUrl: string | null;
  onDismiss: () => void;
  /** Reads the change again, after a recovery settled it. */
  onSettled: () => void;
}) {
  const { operation, error } = change;
  const attrs = { 'data-testid': 'live-change-result', 'data-kind': change.kind };
  const dismiss = (
    <Button type="button" variant="link" size="sm" onClick={onDismiss}>
      Dismiss
    </Button>
  );
  if (operation && isStopped(operation)) {
    return (
      <Alert variant="warning" className="mb-4" role="status" data-state="unknown" {...attrs}>
        <TriangleAlert aria-hidden="true" />
        <AlertDescription>
          <p>
            <strong>Not known yet whether live changed.</strong> It seems to have stopped. {dismiss}
          </p>
          <RecoverAction
            siteId={operation.site}
            target={{ kind: 'operation', id: operation.id }}
            onSettled={onSettled}
            announces={false}
          />
        </AlertDescription>
      </Alert>
    );
  }
  if (error || (operation && !isActive(operation) && operation.state !== 'succeeded')) {
    const failure = error ?? operation?.error ?? null;
    return (
      <Alert variant="destructive" className="mb-4" role="alert" data-state="failed" {...attrs}>
        <TriangleAlert aria-hidden="true" />
        <AlertDescription>
          <p>
            <strong>Live not changed.</strong> {refusalText(failure?.code, failure?.message)} {dismiss}
          </p>
        </AlertDescription>
      </Alert>
    );
  }
  if (!operation || isActive(operation)) {
    return (
      <Alert className="mb-4" role="status" data-state="running" {...attrs}>
        <Spinner />
        <AlertDescription>
          <p>{RUNNING[change.kind](change.what)}</p>
          <p className="text-muted-foreground text-xs">Live is unchanged until it commits.</p>
        </AlertDescription>
      </Alert>
    );
  }
  return <Succeeded change={change} operation={operation} liveUrl={liveUrl} dismiss={dismiss} />;
}

function Succeeded({
  change,
  operation,
  liveUrl,
  dismiss,
}: {
  change: LiveChange;
  operation: CoreOperation;
  liveUrl: string | null;
  dismiss: ReactNode;
}) {
  const result = operation.result ?? null;
  const noop = result?.state === 'noop';
  const pending = operation.delivery?.state === 'pending';
  return (
    <Alert
      variant="info"
      className="mb-4"
      role="status"
      data-state={noop ? 'noop' : 'succeeded'}
      data-testid="live-change-result"
      data-kind={change.kind}
    >
      <CircleCheck aria-hidden="true" />
      <AlertDescription>
        <p>
          <strong>
            {noop ? 'Nothing changed: live already was that version.' : `${DONE[change.kind](change.what)}.`}
          </strong>{' '}
          {liveUrl && change.kind !== 'offline' ? (
            <a
              className={linkClass}
              href={liveUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-link="live-change-live"
            >
              Open live <ICON.external className="inline size-3.5" aria-hidden="true" />
            </a>
          ) : null}{' '}
          {dismiss}
        </p>
        {!noop ? (
          <p className="text-muted-foreground text-xs" data-testid="live-change-version">
            Live is {versionName(result?.generation)}
            {pending ? '; visitors may see the previous version until the cache update completes' : ''}. It is listed in
            History like every publication.
          </p>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

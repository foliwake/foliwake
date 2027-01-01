// The confirmation of a publication: every selected page, the exact prepared version (`expect`) the engine
// re-checks, what a selected shared part (header, footer) changes on every page, and newer edits or code
// that do not go live with it.
import type { Dispatch, SetStateAction } from 'react';

import type { ReleasePage, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { plural, whenPrepared } from '../shared';
import { waitingNoun } from '../path/path-texts';
import type { SitePath } from '../path/use-site-path';
import { NewerPreview } from './newer-preview';
import { pageName, sharedChange } from './status';
import type { PublishRequest } from './use-page-rules';

import { ICON } from '@/components/icons';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

export function PublishConfirm({
  site,
  view,
  confirm,
  setConfirm,
  one,
  label,
  ops,
  setFollowed,
  showNewest,
}: {
  site: SiteView;
  view: SitePath['view'];
  confirm: PublishRequest | null;
  setConfirm: (confirm: PublishRequest | null) => void;
  one: SitePath['one'];
  label: { short: string; long: string };
  ops: SitePath['ops'];
  /** Shows a later preview, which is ready; null: there is none. This one can not be published any more then. */
  showNewest: (() => void) | null;
  setFollowed: Dispatch<SetStateAction<{ publish: { id: string; pages: ReleasePage[] } | null }>>;
}) {
  const { api } = useApp();
  const liveHost = (() => {
    if (view?.links.live.base) return new URL(view.links.live.base).hostname;
    return site.addresses?.liveHosts[0] ?? site.raw.liveHosts?.[0] ?? 'live';
  })();
  return (
    <Dialog open={confirm !== null && !confirm.isSent} onOpenChange={(open) => !open && setConfirm(null)}>
      {confirm && !confirm.isSent ? (
        <DialogContent className="sm:max-w-xl" data-testid="confirm-dialog" initialFocus="[data-cancel]">
          <DialogHeader>
            <DialogTitle>Publish {plural(confirm.pages.length, 'page')}?</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3 text-sm">
            <div data-testid="confirm-publish" className="grid gap-3">
              <ul className="bg-muted/50 grid max-h-56 gap-1 overflow-y-auto rounded-md border p-2">
                {confirm.pages.map((page) => (
                  <li key={page.pageId}>
                    <span className="font-medium">{pageName(page)}</span>{' '}
                    <span className="text-muted-foreground font-mono text-xs">{page.path}</span>
                    {page.state === 'moved' && page.livePath
                      ? ` (address changes from ${page.livePath} to ${page.path})`
                      : ''}
                  </li>
                ))}
              </ul>
              <p>
                Publish the preview prepared {whenPrepared(confirm.previewAt)} to {liveHost}.{' '}
                {confirm.others > 0 ? (
                  <span data-testid="confirm-others">
                    {plural(confirm.others, 'other changed page')} {confirm.others === 1 ? 'stays' : 'stay'}{' '}
                    unpublished.
                  </span>
                ) : null}
                {confirm.others > 0 ? ' ' : null}
                {confirm.pages.some((p) => p.shared)
                  ? 'The content of other pages stays unchanged.'
                  : 'Other pages stay unchanged.'}
                {confirm.useSelected.length
                  ? ` Pages of ${confirm.useSelected.join(', ')} are published from the previously accepted version.`
                  : ''}
              </p>
            </div>
            <SharedParts pages={confirm.pages} />
            {/* Newer edits in the source only warn; the reviewed preview is what goes live. */}
            {one.waiting ? (
              <Alert variant="warning" data-testid="confirm-pending-edits">
                <AlertDescription>
                  <p>
                    {label.long === 'Google Drive' ? 'Drive' : label.long} has {plural(one.waiting, waitingNoun(one))}{' '}
                    newer than this preview; {one.waiting === 1 ? 'it does' : 'they do'} not go live with this
                    publication.
                  </p>
                </AlertDescription>
              </Alert>
            ) : null}
            {view?.preview?.pendingCode ? (
              <Alert variant="warning" data-testid="confirm-pending-code">
                <AlertDescription>
                  <p>
                    New code is waiting in preview; {confirm.pages.length === 1 ? 'this page goes' : 'these pages go'}{' '}
                    live on the current code — release first to publish {confirm.pages.length === 1 ? 'it' : 'them'} as
                    previewed.
                  </p>
                </AlertDescription>
              </Alert>
            ) : null}
            <p className="text-muted-foreground text-xs" data-testid="confirm-stale-note">
              Only the pages listed here go live, exactly as prepared in that preview; related pages you did not select
              are not included. If the preview or live changes before you confirm, nothing is published.
            </p>
            <ConfirmTechnical confirm={confirm} />
            {showNewest ? <NewerPreview onShow={showNewest} /> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" data-cancel onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={showNewest !== null}
              onClick={() => {
                const request = confirm;
                setConfirm({ ...request, isSent: true });
                void ops
                  .start(() =>
                    api.publish(
                      site.id,
                      request.pages.map((p) => p.pageId).sort(),
                      request.expect,
                      request.useSelected,
                    ),
                  )
                  .then((job) => {
                    setConfirm(null);
                    if (job) setFollowed((f) => ({ ...f, publish: { id: job.id, pages: request.pages } }));
                  });
              }}
            >
              <ICON.publish aria-hidden="true" />
              Publish {plural(confirm.pages.length, 'page')}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

/** Each selected shared part: it is not a page of its own, so publishing it changes every page that shows it. */
function SharedParts({ pages }: { pages: ReleasePage[] }) {
  const shared = pages.filter((page) => page.shared);
  if (!shared.length) return null;
  return (
    <Alert variant="warning" data-testid="confirm-shared">
      <AlertDescription>
        {shared.map((page) =>
          page.shared ? (
            <p key={page.pageId}>
              <strong>{pageName(page)}</strong> is the {page.shared.slot} of every page. {sharedChange(page.shared)}
            </p>
          ) : null,
        )}
      </AlertDescription>
    </Alert>
  );
}

/** What the server re-checks, for support: closed by default. */
function ConfirmTechnical({ confirm }: { confirm: PublishRequest }) {
  return (
    <details className="text-xs" data-testid="confirm-technical">
      <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer">Technical details</summary>
      <p className="mt-1">
        The server refuses this publication when the preview, live or the fetched sources are others by then. This page
        notices another preview or live version within seconds while its tab is visible.
      </p>
      <p className="mt-1 font-mono break-words">
        Live changes only for{' '}
        {confirm.pages
          .map((p) => p.pageId)
          .sort()
          .join(', ')}
        , taken from preview <span className="font-mono">{confirm.expect.preview}</span>
        {Object.keys(confirm.expect.sources).length ? (
          <>
            {' '}
            built from{' '}
            {Object.entries(confirm.expect.sources)
              .map(([id, snapshot]) => `${id} ${snapshot ?? '(none)'}`)
              .join(', ')}
          </>
        ) : null}
        {confirm.useSelected.length
          ? ` (previously accepted snapshot of ${confirm.useSelected.join(', ')} named explicitly)`
          : ''}
        .
      </p>
    </details>
  );
}

// Page details drawer: what changed, the stored live and prepared versions
// side by side (plain text from the server, never rendered as HTML), the
// actions of DrawerActions.tsx («Preview this page», preview/live links, the
// original source when its provider supports a link) and preparation details.
// IDs, hashes and codes sit in a nested Technical details disclosure, closed
// by default. Opening a page changes nothing: it neither updates the preview
// nor selects or approves the page.
import { Info, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

import { ApiError } from '../../api/client';
import type { PageCompare, PendingChange, ReleasePage, ReleaseView, SiteView, SourceLink, CompareSide } from '../../api/types';
import { DrawerActions } from './DrawerActions';
import { pendingText } from './PageTable';
import { useApp } from '../../app-context';
import { whenPrepared } from '../shared';
import { STATUS, pageName } from './status';

import { ICON, PAGE_STATE_ICON } from '@/components/icons';
import { SourceIcon } from '@/components/source-icon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { disclosureClass, monoClass, reviewListClass, textButtonClass } from '@/lib/classes';
import { trapTab } from '@/lib/focus-trap';
import { cn } from '@/lib/utils';

type View = Extract<ReleaseView, { available: true }>;

type Loaded<T> = { state: 'loading' } | { state: 'done'; value: T } | { state: 'failed'; code: string; message: string };

const CHANGE_TEXT: Record<ReleasePage['state'], string> = {
  new: 'A new page: it is not on live yet.',
  changed: 'The prepared version differs from the live version.',
  moved: 'The page moves to a new address when it is published.',
  same: 'The prepared preview matches live for this page.',
  'live-only': 'Published, but not part of the current preview: it was removed from the preview or not prepared this time.',
};

export function PageDrawer({
  site,
  view,
  page,
  selected,
  onSelect,
  onClose,
  onRefresh,
  pending = null,
  sourceShort = 'the source',
  sourceLong = 'the source',
  takeDisabled = true,
  onTake,
  onPreviewPage,
}: {
  site: SiteView;
  view: View;
  page: ReleasePage;
  selected: boolean;
  onSelect: (on: boolean) => void;
  onClose: () => void;
  onRefresh: () => void;
  /** The page's file changed in the source after this preview (drawer.pending); null: nothing known. */
  pending?: PendingChange | null;
  sourceShort?: string;
  sourceLong?: string;
  takeDisabled?: boolean;
  /** The ordinary fetch of every source (not scoped to this page: a scoped fetch verifies no other page). */
  onTake?: () => void;
  /** «Preview this page»: sync this page from its source, then preview it alone (preview-page.ts). */
  onPreviewPage?: () => void;
}) {
  const { api, plugins } = useApp();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const previewRelease = view.preview?.release ?? null;
  const [compare, setCompare] = useState<Loaded<PageCompare> | null>(null);
  const [link, setLink] = useState<Loaded<SourceLink> | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    // Focus returns to the row's title when the drawer closes (it is removed, so the browser does not restore it).
    const opener = document.querySelector<HTMLElement>(`[data-open-page="${CSS.escape(page.pageId)}"]`);
    if (dialog && !dialog.open) dialog.showModal();
    dialog?.querySelector<HTMLElement>('[data-close]')?.focus();
    return () => {
      if (dialog?.open) dialog.close();
      if (opener?.isConnected) opener.focus();
    };
    // Opened once per page (the drawer is keyed by page).
  }, []);

  // Both reads are explicit GETs of stored data for this page and the preview shown in the list.
  useEffect(() => {
    let active = true;
    setLink({ state: 'loading' });
    api.sourceLink(site.id, page.pageId).then(
      (value) => active && setLink({ state: 'done', value }),
      (e: unknown) => active && setLink({ state: 'failed', code: e instanceof ApiError ? e.code : 'ERROR', message: e instanceof Error ? e.message : 'Unavailable.' }),
    );
    if (previewRelease) {
      setCompare({ state: 'loading' });
      api.comparePage(site.id, page.pageId, previewRelease).then(
        (value) => active && setCompare({ state: 'done', value }),
        (e: unknown) =>
          active &&
          setCompare({
            state: 'failed',
            code: e instanceof ApiError ? e.code : 'ERROR',
            message: e instanceof Error ? e.message : 'Unavailable.',
          }),
      );
    } else setCompare(null);
    return () => {
      active = false;
    };
  }, [api, site.id, page.pageId, previewRelease]);

  const status = STATUS[page.state];
  const StateIcon = PAGE_STATE_ICON[page.state];
  const name = pageName(page);
  const pageSource = page.source ? (site.sources.find((s) => s.id === page.source) ?? null) : null;
  const sourceName = page.source ? (pageSource?.displayName ?? page.source) : null;

  const trap = (event: KeyboardEvent<HTMLDialogElement>) => trapTab(event, ref.current);

  return (
    <dialog
      ref={ref}
      className={cn(
        'bg-card text-card-foreground fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-dvh w-full max-w-2xl',
        'overflow-y-auto border-l p-0 shadow-xl backdrop:bg-black/40',
      )}
      aria-labelledby={titleId}
      data-testid="page-drawer"
      data-page={page.pageId}
      onKeyDown={trap}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div className="grid gap-5 p-5 md:p-6 [&>section]:grid [&>section]:gap-2">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id={titleId} className="text-xl">
              {name}
            </h2>
            <p className={monoClass}>
              {page.state === 'moved' && page.livePath ? `${page.livePath} → ${page.path}` : page.path}
            </p>
            <p className="mt-1 flex flex-wrap items-center gap-1 text-sm">
              <Badge variant={status.kind}>
                <StateIcon aria-hidden="true" />
                {status.label}
              </Badge>
              {sourceName ? <span className="text-muted-foreground"> · {sourceName}</span> : null}
            </p>
          </div>
          <Button type="button" variant="ghost" size="icon" aria-label="Close page details" data-close onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </div>

        <DrawerActions page={page} link={link?.state === 'done' ? link.value : null} plugins={plugins} onPreviewPage={onPreviewPage} disabled={takeDisabled} />
        {page.selectable ? (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={selected} onChange={(e) => onSelect(e.target.checked)} /> Select this page for publishing
          </label>
        ) : null}

        <section aria-labelledby={`${titleId}-changed`}>
          <h3 id={`${titleId}-changed`}>What changed</h3>
          <p>{CHANGE_TEXT[page.state]}</p>
          {page.state === 'moved' && page.livePath ? (
            <p>
              Address: <span className={monoClass}>{page.livePath}</span> → <span className={monoClass}>{page.path}</span>
            </p>
          ) : null}
          {page.problem ? (
            <p className="text-warning text-sm" data-testid="drawer-problem">
              {page.problem}
            </p>
          ) : null}
        </section>

        {pending ? (
          <section aria-labelledby={`${titleId}-source`} data-testid="drawer-pending">
            <h3 id={`${titleId}-source`} className="flex items-center gap-2">
              {pageSource ? <SourceIcon source={pageSource} className="text-muted-foreground size-5" /> : null}
              In the source
            </h3>
            <p>
              {pending.kind === 'removed' ? `The file of this page was removed in ${sourceLong}` : `${sourceLong} has a version newer than the preview`}: <span className={monoClass}>{pending.path}</span>
              {' · '}
              {pendingText(pending, sourceShort).split(' · ').slice(1).join(' · ') || 'time unknown'}.
            </p>
            {onTake ? (
              <Button type="button" variant="outline" size="sm" className="w-fit" disabled={takeDisabled} onClick={onTake}>
                <ICON.take aria-hidden="true" />
                Take into preview
              </Button>
            ) : null}
          </section>
        ) : null}

        <section aria-labelledby={`${titleId}-versions`} data-testid="page-compare">
          <h3 id={`${titleId}-versions`}>Live and prepared versions</h3>
          <p className="text-muted-foreground" data-testid="compare-scope">
            This compares the stored versions: the one prepared for the preview{view.preview ? ` (${whenPrepared(view.preview.at)})` : ''} and the one on live. It does not
            read the latest source{sourceName ? ` from ${sourceName}` : ''}; edits saved there since appear only after you update the preview.
          </p>
          <dl className={reviewListClass} data-testid="compare-facts">
            <div>
              <dt>Preview prepared</dt>
              <dd>{view.preview ? whenPrepared(view.preview.at) : 'No preview is prepared'}</dd>
            </div>
            <div>
              <dt>Live published</dt>
              <dd data-testid="live-published">
                {page.livePath === null || !view.live ? 'Not on live yet' : `Current live version published ${whenPrepared(view.live.at)}`}
              </dd>
            </div>
          </dl>
          <CompareView compare={compare} onRefresh={onRefresh} />
        </section>

        <section aria-labelledby={`${titleId}-prepared`}>
          <h3 id={`${titleId}-prepared`}>Preparation</h3>
          <p>{preparationText(view)}</p>
          {page.previewed === false ? (
            <p className="text-muted-foreground">This page was kept from an earlier preparation; it was not prepared again this time.</p>
          ) : null}
          <p className="text-muted-foreground">Opening a page or its preview does not select, approve or publish it.</p>
        </section>

        <details className={disclosureClass} data-testid="drawer-technical">
          <summary>Technical details</summary>
          <dl className={reviewListClass}>
            <div>
              <dt>Page ID</dt>
              <dd className={monoClass}>{page.pageId}</dd>
            </div>
            <div>
              <dt>Prepared path</dt>
              <dd className={monoClass}>{page.previewPath ?? '—'}</dd>
            </div>
            <div>
              <dt>Live path</dt>
              <dd className={monoClass}>{page.livePath ?? '—'}</dd>
            </div>
            <div>
              <dt>Preview release</dt>
              <dd className={monoClass}>{view.preview?.release ?? '—'}</dd>
            </div>
            <div>
              <dt>Live release</dt>
              <dd className={monoClass}>{view.live?.release ?? '—'}</dd>
            </div>
            {page.source ? (
              <div>
                <dt>Source</dt>
                <dd className={monoClass}>
                  {page.source}
                  {view.expect?.sources[page.source] ? ` · ${view.expect.sources[page.source]}` : ''}
                </dd>
              </div>
            ) : null}
            {compare?.state === 'done' ? (
              <div>
                <dt>Stored bytes</dt>
                <dd className={monoClass}>
                  live {compare.value.live?.bytes ?? '—'} · prepared {compare.value.preview?.bytes ?? '—'}
                </dd>
              </div>
            ) : null}
            {link?.state === 'done' && !link.value.url ? (
              <div>
                <dt>Original source link</dt>
                <dd className={monoClass}>{link.value.reason ?? 'not available'}</dd>
              </div>
            ) : link?.state === 'failed' ? (
              <div>
                <dt>Original source link</dt>
                <dd className={monoClass}>{link.code}</dd>
              </div>
            ) : null}
          </dl>
        </details>
      </div>
    </dialog>
  );
}

/** How the page was prepared relative to the code live runs. */
function preparationText(view: View): string {
  if (!view.preview) return 'No preview is prepared.';
  if (view.preview.codeCurrent) return 'Prepared with the same code as live.';
  if (view.preview.pendingCode) return 'New code is waiting in preview; this page goes live on the current code — release first to publish it as previewed.';
  return 'Live now runs different code; update the preview before publishing.';
}

function CompareView({ compare, onRefresh }: { compare: Loaded<PageCompare> | null; onRefresh: () => void }) {
  if (compare === null) return <p className="text-muted-foreground">No preview is prepared, so there is nothing to put side by side.</p>;
  if (compare.state === 'loading')
    return (
      <p className="text-muted-foreground" role="status">
        Reading the stored versions…
      </p>
    );
  if (compare.state === 'failed') {
    if (compare.code === 'PREVIEW_CHANGED') {
      return (
        <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert" data-testid="compare-preview-changed">
          <p>
            The preview changed after this list was read, so the version shown here is no longer current.{' '}
            <button type="button" className={textButtonClass} onClick={onRefresh}>
              Refresh the page list
            </button>
          </p>
        </div>
      );
    }
    if (compare.code === 'PAGE_UNKNOWN') return <p className="text-muted-foreground">This page is neither in the prepared preview nor on live.</p>;
    if (compare.code === 'NOT_FOUND' || compare.code === 'HTTP_404')
      return <p className="text-muted-foreground">This admin server cannot show stored page versions yet.</p>;
    return (
      <p className="text-warning text-sm" data-testid="compare-failed">
        The stored versions could not be read: {compare.message}
      </p>
    );
  }
  const { live, preview, same } = compare.value;
  return (
    <>
      {same ? <p data-testid="compare-same">The stored live and prepared versions are identical.</p> : null}
      {!same && live && preview && live.text === preview.text ? (
        <p className="text-warning text-sm" data-testid="compare-structure-note">
          The text is the same, but these versions differ: sections, block settings or something else plain text cannot show. Check the page itself in the preview.
        </p>
      ) : null}
      <div className="grid gap-3 md:grid-cols-2">
        <CompareColumn label="Live" side={live} empty="Not on live yet." testId="compare-live" />
        <CompareColumn label="Prepared preview" side={preview} empty="Removed from the preview." testId="compare-preview" prepared />
      </div>
    </>
  );
}

function CompareColumn({ label, side, empty, testId, prepared = false }: { label: string; side: CompareSide | null; empty: string; testId: string; prepared?: boolean }) {
  return (
    <div className={cn('grid content-start gap-1.5 rounded-lg border p-3 text-sm', prepared && 'bg-accent/40')} data-testid={testId}>
      <span className="text-muted-foreground text-[11px] font-semibold tracking-wider uppercase">{label}</span>
      {side ? (
        <>
          <strong className="font-semibold">{side.title ?? side.path}</strong>
          {side.description ? <p className="text-muted-foreground">{side.description}</p> : null}
          {side.sections ? (
            <ul className="text-muted-foreground list-disc pl-5 text-xs" data-testid="compare-sections">
              {side.sections.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}
          <div className="bg-muted/40 max-h-80 overflow-y-auto rounded-md p-2 text-xs whitespace-pre-wrap wrap-anywhere" data-slot="compare-text">
            {side.text}
          </div>
          {side.truncated ? (
            <small className="text-muted-foreground flex items-center gap-1 text-xs">
              <Info className="size-3.5 shrink-0" aria-hidden="true" /> Shortened: only the beginning of this version is shown.
            </small>
          ) : null}
        </>
      ) : (
        <p className="text-muted-foreground">{empty}</p>
      )}
    </div>
  );
}

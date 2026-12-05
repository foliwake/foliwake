// Below the list of Pages: the selection and Publish, the stale-source opt-in and the blocked reasons.
import { useRef } from 'react';

import type { Job, ReleasePage, SiteView, SourceView } from '../../api/types';
import { useApp } from '../../app-context';
import { siteHash } from '../../routes';
import { plural } from '../shared';
import type { SitePath } from '../path/use-site-path';
import type { PageReason } from './blocked-reasons';
import { link, textButton } from './links';

import { ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';

/** How many pages are selected (and hidden by the filters), Select changed, Clear and Publish. */
export function SelectionFooter({
  site,
  view,
  selected,
  setSelected,
  hidden,
  differing,
  setCleared,
  publishable,
  blocked,
  openConfirm,
}: {
  site: SiteView;
  view: SitePath['view'];
  selected: string[];
  setSelected: (next: string[]) => void;
  hidden: number;
  differing: number;
  setCleared: (cleared: boolean) => void;
  publishable: Set<string>;
  blocked: boolean;
  openConfirm: () => void;
}) {
  /** The selection count: focus lands here after «Select changed» or «Clear», which hide themselves. */
  const summaryRef = useRef<HTMLParagraphElement>(null);
  return (
    <>
      {site.problem ? null : (
        // On a phone the footer stays at the bottom of the screen while the list is in view (§2).
        <div
          className="bg-muted/95 max-md:supports-[backdrop-filter]:bg-muted/80 flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 max-md:sticky max-md:bottom-0 max-md:z-20 max-md:backdrop-blur md:bg-muted/40 md:px-5"
          data-testid="selection-footer"
        >
          <p
            className="text-sm outline-none"
            aria-live="polite"
            data-testid="selection-summary"
            id="selection-summary"
            ref={summaryRef}
            tabIndex={-1}
          >
            {view?.preview && differing === 0 && selected.length === 0
              ? 'Nothing to publish'
              : `${plural(selected.length, 'page')} selected`}
            {hidden ? <span data-testid="selection-hidden"> ({hidden} hidden by the filters)</span> : null}
            {view?.preview && differing > selected.length ? (
              <>
                {' '}
                ·{' '}
                <button
                  type="button"
                  className={textButton}
                  onClick={() => {
                    setCleared(false);
                    setSelected([...publishable]);
                    summaryRef.current?.focus();
                  }}
                >
                  Select changed
                </button>
              </>
            ) : null}
            {selected.length ? (
              <>
                {' '}
                ·{' '}
                <button
                  type="button"
                  className={textButton}
                  aria-label="Clear selection"
                  onClick={() => {
                    setSelected([]);
                    summaryRef.current?.focus();
                  }}
                >
                  Clear
                </button>
              </>
            ) : null}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              disabled={blocked}
              aria-describedby="selection-summary blocked-reasons"
              onClick={openConfirm}
            >
              <ICON.publish aria-hidden="true" />
              {selected.length ? `Publish ${plural(selected.length, 'page')}…` : 'Publish…'}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

/** Publishing the selected pages of a source whose update failed from its previously accepted version. */
export function StaleSources({
  staleSources,
  selectedPages,
  useSelected,
  setUseSelected,
}: {
  staleSources: SourceView[];
  selectedPages: ReleasePage[];
  useSelected: string[];
  setUseSelected: (next: (list: string[]) => string[]) => void;
}) {
  return (
    <>
      {staleSources.some((s) => selectedPages.some((p) => p.source === s.id)) ? (
        <div className="grid gap-2 border-t px-4 py-3 text-sm md:px-5" data-testid="stale-sources">
          {staleSources
            .filter((s) => selectedPages.some((p) => p.source === s.id))
            .map((source) => (
              <label key={source.id} className="flex items-center gap-2">
                <Checkbox
                  checked={useSelected.includes(source.id)}
                  onChange={(e) =>
                    setUseSelected((list) =>
                      e.target.checked ? [...list, source.id] : list.filter((id) => id !== source.id),
                    )
                  }
                />
                Publish {source.displayName} pages from the previously accepted version
              </label>
            ))}
        </div>
      ) : null}
    </>
  );
}

/** Why Publish is disabled, with the action that helps. */
export function BlockedReasonList({
  site,
  view,
  reasons,
  startPreview,
  runningPreview,
  runningPublish,
  ops,
  sourceName,
}: {
  site: SiteView;
  view: SitePath['view'];
  reasons: PageReason[];
  startPreview: () => void;
  runningPreview: Job | null;
  runningPublish: Job | null;
  ops: SitePath['ops'];
  sourceName: (id: string) => string;
}) {
  const { api } = useApp();
  return (
    <ul
      className="text-muted-foreground grid gap-1 px-4 pb-3 text-xs empty:hidden md:px-5"
      id="blocked-reasons"
      data-testid="blocked-reasons"
      aria-live="polite"
    >
      {reasons
        // «Nothing is selected» is the selection summary's own line; it is not said twice.
        .filter((r) => r.code !== 'NOTHING_SELECTED')
        .map((r) => (
          <li key={`${r.code}-${r.evidence.source ?? ''}`} data-code={r.code}>
            {r.message} {r.action}{' '}
            {r.code === 'SNAPSHOT_CHANGED' ||
            r.code === 'CODE_CHANGED' ||
            r.code === 'PREVIEW_UNVERIFIED' ||
            r.code === 'NO_PREVIEW' ? (
              <button
                type="button"
                className={textButton}
                onClick={startPreview}
                disabled={Boolean(runningPreview) || Boolean(runningPublish)}
              >
                Update preview
              </button>
            ) : null}
            {r.code === 'STALE_SOURCE' && r.evidence.source ? (
              <>
                <button
                  type="button"
                  className={textButton}
                  onClick={() => {
                    const id = r.evidence.source;
                    if (id) void ops.start(() => api.preview(site.id, null, [id]));
                  }}
                  disabled={
                    Boolean(runningPreview) || Boolean(runningPublish) || ops.runningFor(r.evidence.source) !== null
                  }
                >
                  Retry {sourceName(r.evidence.source)} update
                </button>{' '}
                ·{' '}
                <a className={link} href={siteHash(site.id, 'sources', r.evidence.source)}>
                  View source details
                </a>
              </>
            ) : null}
          </li>
        ))}
    </ul>
  );
}

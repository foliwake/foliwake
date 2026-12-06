// Under the strip of Pages: why Publish is refused now, with the action that helps, and the opt-in to publish
// the pages of a source whose latest update failed from its previously accepted version.
import type { Job, ReleasePage, SiteView, SourceView } from '../../api/types';
import { useApp } from '../../app-context';
import { siteHash } from '../../routes';
import type { SitePath } from '../path/use-site-path';
import type { PageReason } from './blocked-reasons';
import { link, textButton } from './links';

import { Checkbox } from '@/components/ui/checkbox';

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

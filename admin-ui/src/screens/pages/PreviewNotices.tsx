// Under the strip of Pages: why the preview state is unavailable, the review links' note, and the pages
// the latest preview update left out (moved from the former page list).
import type { ReleaseView, SiteView } from '../../api/types';
import { ProblemList, problemSummary } from '../../components/problem-list';
import { siteHash } from '../../routes';
import { plural } from '../shared';
import { LinkNote } from '../path/LinkNote';
import type { SitePath } from '../path/use-site-path';
import { link } from './links';

/** Whether there is a preview, its links, and the pages left out of it. */
export function PreviewStatus({
  site,
  release,
  view,
}: {
  site: SiteView;
  release: ReleaseView | null;
  view: SitePath['view'];
}) {
  return (
    <>
      <div
        data-testid="preview-status"
        className="grid gap-1 border-b px-4 py-3 text-sm empty:hidden md:px-5"
        id="pages-list"
      >
        {release && !release.available ? (
          <p className="text-muted-foreground">The preview state is unavailable: {release.reason}</p>
        ) : null}
        {view ? <LinkNote links={view.links} siteId={site.id} /> : null}
      </div>

      {view?.omitted?.length ? (
        <div className="bg-warning-surface grid gap-2 border-b px-4 py-3 text-sm md:px-5" data-testid="left-out">
          <p>
            <strong>
              {plural(view.omitted.length, 'page was', 'pages were')} left out of the latest preview update
            </strong>{' '}
            · their published version is unchanged · {problemSummary(view.omitted.flatMap((page) => page.problems))}
          </p>
          <ProblemList
            problems={view.omitted.flatMap((page) => page.problems)}
            testId="omitted-problems"
            support={view.omitted.map((page) => page.pageId ?? page.file).join(', ')}
          />
        </div>
      ) : view && (view.leftOut.length || view.pages.some((p) => p.problem)) ? (
        <div className="bg-warning-surface border-b px-4 py-3 text-sm md:px-5" data-testid="left-out">
          <p>
            {plural(view.leftOut.length + view.pages.filter((p) => p.problem).length, 'page was', 'pages were')} omitted
            from the latest preview update
            {view.leftOut.length ? ` (not listed below: ${view.leftOut.join(', ')})` : ''}.{' '}
            <a className={link} href={siteHash(site.id, 'sources')}>
              Sources
            </a>{' '}
            can check a source.
          </p>
        </div>
      ) : null}
    </>
  );
}

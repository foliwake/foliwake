// The second station of the code strip: the code visitors get now, as the printed sheet (no crop marks),
// how it got there, Open live, and Make previous code live… (one step back, confirmed in a dialog).
import type { CodeRolloutReady, SiteView } from '../../api/types';
import { siteHash } from '../../routes';
import { TAKE_OFFLINE } from '../live-change/texts';
import { UNCOUNTED, nothingLiveText } from '../path/live-pages';
import { noSitemapText } from './sitemap-texts';
import { plural } from '../shared';
import { ICON } from '@/components/icons';
import { linkClass } from '@/lib/classes';

import { Commit, Details, Figure, RegisterLine, Slip, stationLinkClass } from './code-parts';
import { stepFigure } from '@/lib/time';
import { goesOffline, liveSha, releasedHere } from './ResultSlot';
import type { CodeRollout } from './use-code-rollout';

type Live = NonNullable<CodeRolloutReady['live']>;

// How live got its code, by the operation that made it.
const HOW: Record<string, string> = {
  site_migration: 'Released with every page.',
  content_publish: 'Code unchanged since; pages published later.',
  unpublish: 'Code unchanged since; pages unpublished later.',
  rollback_full: 'Rolled back.',
  rollback_code: 'Code rolled back.',
  code_release: 'Code switched without a rebuild.',
  init: 'Site created.',
};

function howItGotThere(ready: CodeRolloutReady, live: Live): string {
  const deploy = ready.lastDeploy;
  if (deploy?.result === 'released' && deploy.siteRelease === live.siteRelease)
    return 'Released automatically after a push.';
  return (live.kind && HOW[live.kind]) || 'Live since then.';
}

/** Said only when the number of pages is no matter of course: none, or not known. */
function livePagesText({ pages, generation }: Live): string | null {
  if (pages === null) return UNCOUNTED;
  return pages === 0 ? `${nothingLiveText(generation)}.` : null;
}

function OpenLive({ site }: { site: SiteView }) {
  const url = site.addresses?.liveUrl ?? null;
  if (!url) return null;
  return (
    <a className={stationLinkClass} href={`${url}/`} target="_blank" rel="noreferrer">
      Open live
      <ICON.external className="size-3.5" aria-hidden="true" />
    </a>
  );
}

function LiveFacts({ site, ready, live }: { site: SiteView; ready: CodeRolloutReady; live: Live }) {
  const figure = stepFigure(live.committedAt, 'released');
  return (
    <>
      {figure ? <Figure value={figure} /> : null}
      <Slip kind="print" title={<span data-testid="live-since">{howItGotThere(ready, live)}</span>}>
        <span data-testid="live-commit">
          <Commit revision={live.sourceRevision} repository={site.raw.code.repository} />
        </span>
      </Slip>
    </>
  );
}

/** What the site code asked for with `sitemap`, and why there is none. */
function SitemapLine({ sitemap }: { sitemap: NonNullable<Live['sitemap']> }) {
  const { target, urls, none } = sitemap;
  return (
    <p className="text-muted-foreground text-xs" data-testid="live-sitemap" data-none={none ?? undefined}>
      {none === null ? (
        <>
          Sitemap: {plural(urls, 'page')} at <span className="font-mono">{target}</span>.
        </>
      ) : (
        <>No sitemap: {noSitemapText(none)}</>
      )}
    </p>
  );
}

function OtherCodeNote({ site }: { site: SiteView }) {
  return (
    <p className="text-muted-foreground text-xs" data-testid="preview-other-code">
      The content preview was prepared with other code; update it on{' '}
      <a className={linkClass} href={siteHash(site.id, 'pages')}>
        Pages
      </a>{' '}
      before publishing.
    </p>
  );
}

export function LiveStation({
  site,
  rollout,
  onRollback,
}: {
  site: SiteView;
  rollout: CodeRollout;
  /** Null: there is no other code to go back to, or the role may not. */
  onRollback: (() => void) | null;
}) {
  const view = rollout.view;
  const ready = view?.available ? view : null;
  const live = ready?.live ?? null;
  const count = live ? livePagesText(live) : null;
  return (
    <div className="code-station flex min-w-0 flex-col gap-2" data-testid="live-card">
      <RegisterLine tone={live ? 'done' : 'quiet'} />
      <h2 className="text-muted-foreground text-[0.8125rem] font-semibold">Live</h2>
      {view && !view.available ? (
        <p className="text-muted-foreground" data-testid="live-unavailable">
          Not read: {view.reason}
        </p>
      ) : null}
      {ready && !live ? <p className="text-muted-foreground">Nothing is live yet.</p> : null}
      {ready && live ? <LiveFacts site={site} ready={ready} live={live} /> : null}
      {count ? <p data-testid="live-count">{count}</p> : null}
      {live?.sitemap ? <SitemapLine sitemap={live.sitemap} /> : null}
      {ready?.notes?.map((note) => (
        <p key={note} className="text-muted-foreground text-xs" data-testid="site-note">
          {note}
        </p>
      ))}
      {ready?.previewOnOtherCode ? <OtherCodeNote site={site} /> : null}
      <p className="flex flex-wrap items-center gap-x-5 gap-y-1">
        {live && live.pages !== 0 ? <OpenLive site={site} /> : null}
        {onRollback ? (
          <button
            type="button"
            className={stationLinkClass}
            disabled={rollout.running}
            data-testid="rollback"
            onClick={onRollback}
          >
            <ICON.rollback className="size-3.5" aria-hidden="true" />
            {ready && goesOffline(ready) ? TAKE_OFFLINE : 'Make previous code live'}…
          </button>
        ) : null}
      </p>
      {releasedHere(rollout) ? <p className="code-stamp">Code live · {liveSha(rollout)}</p> : null}
      {live && ready?.liveIsRollback ? (
        <p className="text-muted-foreground text-xs" data-testid="live-is-rollback">
          Live is a rollback. To go further back, choose a version in History.
        </p>
      ) : null}
      {live ? (
        <Details>
          <dt>Code release</dt>
          <dd className="font-mono">{live.codeRelease}</dd>
          <dt>Site release</dt>
          <dd className="font-mono">{live.siteRelease}</dd>
          <dt>Commit</dt>
          <dd className="font-mono">{live.sourceRevision ?? 'unknown'}</dd>
        </Details>
      ) : null}
    </div>
  );
}

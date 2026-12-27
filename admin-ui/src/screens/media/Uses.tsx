// Where a picture stands: the pages of the live site and of the preview that show it, which version each shows, and what
// is left to do until visitors see the current one. And the same in one sentence, before a new version is made.
import { useState } from 'react';

import type { MediaItem, UsedOnPage, UsingPage } from '../../api/media-types';
import { siteHash } from '../../routes';
import type { Using } from './use-uses';
import { NOT_KNOWN, NOWHERE, channelText, goneText, nextStep, reachText, showsEarlier, trashText } from './uses-words';

import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { linkClass, reviewListClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/** Pages shown before somebody asks for all. */
const FIRST = 5;

const PARTS = { header: 'Header of other pages', footer: 'Footer of other pages' } as const;

function Channel({ name, used, current }: { name: string; used: UsedOnPage | null; current: number }) {
  if (used === null) return <span>{name}: not shown</span>;
  const isEarlier = showsEarlier(used, current);
  const text = `${name}: version ${used.versions.join(' and ')}${isEarlier ? ' (earlier)' : ''}`;
  const look = cn(isEarlier && 'text-mark');
  if (used.link === null) return <span className={look}>{text}</span>;
  return (
    <a
      className={cn('inline-flex items-center gap-1 underline underline-offset-4', look)}
      href={used.link}
      target="_blank"
      rel="noreferrer"
    >
      {text}
      <ICON.external className="size-3" aria-hidden="true" />
      <span className="sr-only">, opens in a new tab</span>
    </a>
  );
}

function PageRow({ site, page, current }: { site: string; page: UsingPage; current: number }) {
  // As the channel has it that shows the picture: another one may have the page as something else.
  const { shared, path } = page.preview ?? page.live ?? page;
  return (
    <li className="grid gap-1 border-b py-2 last:border-0" data-page={page.id}>
      <span className="flex flex-wrap items-baseline gap-x-2">
        <a className={linkClass} href={siteHash(site, 'pages', page.id)}>
          {page.title ?? path}
        </a>
        <span className="text-muted-foreground font-mono text-xs wrap-anywhere">{shared ? PARTS[shared] : path}</span>
      </span>
      <span className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <Channel name="Live" used={page.live} current={current} />
        <Channel name="Preview" used={page.preview} current={current} />
        {page.source === 'gone' ? <span>no longer in its source</span> : null}
      </span>
    </li>
  );
}

function PageList({
  site,
  pages,
  total,
  current,
}: {
  site: string;
  pages: UsingPage[];
  total: number;
  current: number;
}) {
  const [isWhole, setIsWhole] = useState(false);
  const shown = isWhole ? pages : pages.slice(0, FIRST);
  return (
    <>
      <ul className="grid" data-testid="media-pages">
        {shown.map((page) => (
          <PageRow key={page.id} site={site} page={page} current={current} />
        ))}
      </ul>
      {shown.length < pages.length ? (
        <button type="button" className={cn(textButtonClass, 'w-fit')} onClick={() => setIsWhole(true)}>
          Show {pages.length === total ? `all ${total}` : `the first ${pages.length} of ${total}`} pages
        </button>
      ) : null}
    </>
  );
}

function Told({ site, current, uses }: { site: string; current: number; uses: NonNullable<Using['uses']> }) {
  const step = nextStep(uses, current);
  const gone = goneText(uses.sources.gone);
  return (
    <>
      {uses.total === 0 ? (
        <p>{NOWHERE}</p>
      ) : (
        <dl className={reviewListClass}>
          <div>
            <dt>Live site</dt>
            <dd>{channelText(uses.live, 'nothing is published yet')}</dd>
          </div>
          <div>
            <dt>Preview</dt>
            <dd>{channelText(uses.preview, 'there is no preview yet')}</dd>
          </div>
        </dl>
      )}
      {step ? (
        <Note title={step.state}>
          {step.todo} {gone}{' '}
          <a className={linkClass} href={siteHash(site, 'pages')}>
            Open Pages
          </a>
        </Note>
      ) : null}
      {uses.total > 0 ? <PageList site={site} pages={uses.pages} total={uses.total} current={current} /> : null}
      <p className="text-muted-foreground text-xs">{NOT_KNOWN}</p>
    </>
  );
}

function Unread({ using }: { using: Using }) {
  if (using.failure === null) return <p className="text-muted-foreground">Looking for its pages…</p>;
  const isChanging = using.failure.code === 'MEDIA_SITE_CHANGING';
  return (
    <p className="text-warning">
      {isChanging ? '' : 'The pages that show it could not be read: '}
      {using.failure.message}{' '}
      <button type="button" className={textButtonClass} onClick={using.read}>
        {isChanging ? 'Check again' : 'Try again'}
      </button>
    </p>
  );
}

export function Uses({ site, item, using }: { site: string; item: MediaItem; using: Using }) {
  return (
    <section className="grid gap-2 text-sm" aria-labelledby="media-uses" data-testid="media-uses">
      <h3 id="media-uses" className="text-sm font-semibold">
        Where it stands
      </h3>
      <div role="status" className="grid gap-2">
        {using.uses ? <Told site={site} current={item.current} uses={using.uses} /> : <Unread using={using} />}
      </div>
    </section>
  );
}

/** Whether the picture may go to the trash: only while no page shows it, and else which pages do. */
export function Standing({ site, item, using }: { site: string; item: MediaItem; using: Using }) {
  const { uses } = using;
  return (
    <div role="status" className="grid gap-2 text-sm" data-testid="media-standing">
      {uses === null ? <Unread using={using} /> : <p>{trashText(uses)}</p>}
      {uses !== null && uses.total > 0 ? (
        <PageList site={site} pages={uses.pages} total={uses.total} current={item.current} />
      ) : null}
    </div>
  );
}

/** What a new version will reach, in a dialog that makes one. */
export function Reach({ using }: { using: Using }) {
  return (
    <div role="status" className="text-sm" data-testid="media-reach">
      {using.uses ? <p>{reachText(using.uses)}</p> : <Unread using={using} />}
    </div>
  );
}

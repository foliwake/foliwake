// The words of the recovery controls. Pure (no React).
import type { EngineOperation, EngineStatus } from '../api/recovery-types';
import { shortSha } from '../lib/commit';
import { when } from '../lib/time';
import type { RecoveryTarget } from './target';

type ByKind = Record<RecoveryTarget['kind'], string>;

/** What the button does, before it is pressed. */
export const HINT: ByKind = {
  operation: 'It seems to have stopped. Finishing finds out how far it got and closes it. It is not started again.',
  cache: 'Finishing sends the cache update again and waits for the cache. It publishes no pages again.',
  commit: 'Finishing finds out whether it arrived. If it did not, it may still be brought in.',
};

const GOES_ON = 'and goes on if you close this page.';

export const RUNNING: ByKind = {
  operation: `Finding out how far it got. This can take a minute or two ${GOES_ON}`,
  cache: `Sending the cache update and waiting for the cache. This can take a minute or two ${GOES_ON}`,
  commit: `Finding out whether it arrived. This can take a minute or two ${GOES_ON}`,
};

export const WHO_MAY = 'Your role may not finish it: an author, a developer or an admin of this site can.';

const NAMED = 5;

/** «2 pages: help, about»; the first few IDs of many. */
function pagesText(ids: string[]): string {
  const count = `${ids.length} page${ids.length === 1 ? '' : 's'}`;
  if (ids.length === 0) return 'pages';
  const more = ids.length > NAMED ? ` and ${ids.length - NAMED} more` : '';
  return `${count}: ${ids.slice(0, NAMED).join(', ')}${more}`;
}

const shortId = (id: string): string => id.slice(0, 11);

/** «version 4» of a site release, or its short ID when no recorded operation made it. */
function versionText(release: string | null, { operations }: EngineStatus): string {
  if (!release) return 'the version before';
  const made = operations.find((operation) => operation.site_release === release && operation.generation !== null);
  return made ? `version ${made.generation}` : `version ${shortId(release)}`;
}

/** «site code 7af01c2», by the commit it was made from; else by its release. */
function codeText(release: string | null, revision: string | null, { operations }: EngineStatus): string {
  const known = operations.find((operation) => operation.code_release === release && operation.source_revision);
  const sha = shortSha(revision ?? known?.source_revision);
  const name = sha ?? (release ? shortId(release) : null);
  return name ? `site code ${name}` : 'site code of an unknown commit';
}

function changeText(write: EngineOperation, status: EngineStatus): string {
  const { kind, pages, rollback_to: to, code_release: code, source_revision: revision } = write;
  const collections = write.collections?.join(', ');
  if (kind === 'collection_withdraw') return `A change of the withdrawn versions of ${collections}`;
  if (kind === 'content_publish' && pages.length === 0) {
    return collections ? `Publication of ${collections}` : 'Publication of redirects only';
  }
  if (kind === 'content_publish')
    return `Publication of ${pagesText(pages)}${collections ? `, and ${collections}` : ''}`;
  if (kind === 'unpublish') return `Taking off live ${pagesText(pages)}`;
  if (kind === 'rollback_full') return `Making ${versionText(to, status)} live again, its pages and its code`;
  if (kind === 'code_release') return `New ${codeText(code, revision, status)} for every live page`;
  if (kind === 'rollback_code') return `Earlier ${codeText(to ?? code, revision, status)} for every live page`;
  if (kind === 'site_migration') {
    return `New ${codeText(code, revision, status)}, and every page of the site as prepared with it`;
  }
  return `A change to live (${kind})`;
}

/** The redirects that go live with a change; a publication without pages is about nothing else. */
function redirectsText({ kind, pages, redirects, collections }: EngineOperation): string {
  if (!redirects || (kind === 'content_publish' && pages.length === 0 && !collections)) return '';
  return kind === 'content_publish' ? ', and redirects' : ', with a change of redirects';
}

/** «Publication of 2 pages: help, about, and redirects (started today 10:14)». */
export const goesLiveText = (write: EngineOperation, status: EngineStatus): string =>
  `${changeText(write, status)}${redirectsText(write)} (started ${when(write.created_at)})`;

/** Every page of a change whose text names only the first few; null: the text names all of them, or none. */
export const unnamedPages = ({ kind, pages }: EngineOperation): string[] | null =>
  (kind === 'content_publish' || kind === 'unpublish') && pages.length > NAMED ? pages : null;

// Redirects in words: what the head says, what one address answers, what is wrong with a row, and what a folder rule
// reaches. Nothing here says more than the server answered: a count that was cut is "at least", and a cell is named,
// never quoted.
import type {
  AddressAnswer,
  Coverage,
  RedirectCheck,
  RedirectProblem,
  RedirectRow,
  RedirectTable,
  RowPlace,
  RowsView,
} from '../../api/redirects-types';

export const GUIDE_URL = 'https://docs.foliwake.org/guide/redirects';

/** The lines of `site.yaml` that name a first table. */
export const FIRST_TABLE = 'redirects:\n  from:\n    - path: moves.csv';

const numberOf = (n: number): string => n.toLocaleString('en-US');

const many = (n: number, one: string, more = `${one}s`): string => `${numberOf(n)} ${n === 1 ? one : more}`;

export const rowsOf = (n: number): string => many(n, 'row');

/** "moves.csv", "Publishing, tab Moves (source news)": the default source is not named. */
export function tableName({ source, path, tab }: RedirectTable): string {
  const sheet = tab === null ? path : `${path}, tab ${tab}`;
  return source === 'content' ? sheet : `${sheet} (source ${source})`;
}

export const placeText = (at: RowPlace): string => `${tableName(at)}, row ${numberOf(at.row)}`;

export interface Counts {
  live: number | null;
  preview: number | null;
  changes: number | null;
}

export interface Heads {
  live: string | null;
  preview: string | null;
}

function differText(changes: number | null): string {
  if (changes === null) return '';
  if (changes === 0) return ' They are the same.';
  return ` ${many(changes, 'row differs', 'rows differ')}.`;
}

/** "Live: 640 rows. Preview: 809 rows. 169 rows differ." */
export function headText(heads: Heads, counts: Counts): string {
  if (heads.live === null && heads.preview === null) return 'This site has no preview yet, and nothing is published.';
  const live = heads.live === null ? 'Nothing is published yet.' : `Live: ${rowsOf(counts.live ?? 0)}.`;
  if (heads.preview === null) return `${live} There is no preview.`;
  const both = heads.live !== null;
  return `${live} Preview: ${rowsOf(counts.preview ?? 0)}.${both ? differText(counts.changes) : ''}`;
}

export const VIEWS: Record<RowsView, string> = { preview: 'Preview', live: 'Live', changes: 'Changes' };

const STATUS: Record<number, string> = {
  301: 'permanent',
  302: 'temporary',
  308: 'permanent',
  410: 'gone',
};

/** "301, permanent" */
export const statusText = (status: number): string =>
  STATUS[status] === undefined ? String(status) : `${status}, ${STATUS[status]}`;

const HOST_FIRST = /^[^/]+\.[^/]+\//;

/**
 * The path to ask for, from what a person typed or pasted: a whole URL loses its host, the part after `#` goes, a
 * missing first slash is added. Null: nothing to ask.
 */
export function pathOf(typed: string): string | null {
  const text = typed.trim().split('#')[0]!;
  if (text === '') return null;
  const local = text.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?]*/i, '').replace(/^\/\/[^/?]*/, '');
  if (local.startsWith('/')) return local;
  if (local === '' || local.startsWith('?')) return `/${local}`;
  return `/${HOST_FIRST.test(local) ? local.slice(local.indexOf('/') + 1) : local}`;
}

export const ADDRESS_MAX = 8192;

export interface Said {
  /** "ok": somebody gets an answer there; "none": a 404; "failed": the server could not tell. */
  tone: 'ok' | 'none' | 'failed';
  title: string;
  /** Where it goes, apart so that it can be set as an address. */
  destination: string | null;
  text: string;
}

const NO_ROW = 'No page stands there, and no row that the server kept answers it.';

/** What a visitor gets at the address, in words. */
export function answerSaid(answer: AddressAnswer): Said {
  const { reason, status, destination } = answer;
  if (reason === 'page') {
    return { tone: 'ok', title: 'A page (200)', destination: null, text: 'A page stands there. It wins over any row.' };
  }
  if (reason === 'redirect') {
    return { tone: 'ok', title: `Goes on (${statusText(status)})`, destination, text: '' };
  }
  if (reason === 'gone') {
    const text = 'Visitors are told that the address was removed.';
    return { tone: 'ok', title: 'Gone (410)', destination: null, text };
  }
  if (reason === 'absent') return { tone: 'none', title: 'No answer (404)', destination: null, text: NO_ROW };
  const text = 'The table of this release could not be read. Pages still answer.';
  return { tone: 'failed', title: 'Not known (503)', destination: null, text };
}

/** The rule that gives the answer: "Folder rule /library/* · moves.csv, row 4"; null without one. */
export function ruleText({ match }: AddressAnswer): string | null {
  if (!match) return null;
  const rule = match.pattern === undefined ? `Row ${match.source}` : `Folder rule ${match.pattern}`;
  return `${rule} · ${placeText(match.at)}`;
}

/** Said once under a 404: where the reason can be, since the server gives none. */
export const WHY_NOT =
  'Why not? A row is left out when its new address is no published page, or while a page still stands at the old ' +
  'address: see the problems below. Capitals and .html matter. Access rules of the site can hide an address too.';

export const NO_RELEASE: Record<'live' | 'preview', string> = {
  live: 'Nothing is published yet.',
  preview: 'There is no preview yet.',
};

const WHAT: Record<string, string> = {
  REDIRECT_TABLE_INVALID: 'The table cannot be read',
  REDIRECT_SOURCE_INVALID: 'The old address is not valid',
  REDIRECT_TARGET_INVALID: 'The new address is not valid',
  REDIRECT_STATUS_INVALID: 'The status is not valid',
  REDIRECT_CREDENTIAL: 'The address holds a password or key',
  REDIRECT_DUPLICATE: 'The old address stands in two rows',
  REDIRECT_CYCLE: 'The rows lead in a circle',
  REDIRECT_CHAIN_TOO_LONG: 'Too many rows lead to one another',
  REDIRECT_PREFIX_LIMIT: 'Too many folder rules',
  REDIRECT_OBJECT_INVALID: 'The table cannot be stored',
  REDIRECT_SOURCE_OCCUPIED: 'A page stands at the old address',
  REDIRECT_TARGET_MISSING: 'The new address is no published page',
  REDIRECT_CHAIN: 'The row leads to another row',
  REDIRECT_FRAGMENT_UNCHECKED: 'The part after # was not checked',
  REDIRECT_PREFIX: 'Folder rule',
  REDIRECT_PREFIX_EMPTY: 'The folder rule reaches no page',
  REDIRECT_PREFIX_PARTIAL: 'The folder rule was checked in part',
  REDIRECT_PREFIX_PAGES_STAY: 'Pages still stand in the old folder',
};

/** What is wrong, in plain words; a code this dashboard does not know is shown as it is. */
export const whatOf = (code: string): string => WHAT[code] ?? code;

export const KINDS: Record<RedirectProblem['kind'], string> = {
  error: 'Refuses the table',
  omitted: 'Left out',
  note: 'Note',
};

/** "moves.csv, row 41, column Source" */
export const problemPlace = ({ at, column }: RedirectProblem): string =>
  column === null ? placeText(at) : `${placeText(at)}, column ${column}`;

/** Which release the source was checked against, after "Checked against the pages of". */
export const CHECKED: Record<'live' | 'preview', string> = { live: 'the live site', preview: 'the preview' };

/** Under "The table is refused.": what lifts the refusal, and that nothing is lost meanwhile. */
export const refusedText = ({ errors }: RedirectCheck): string =>
  `Repair ${many(errors, 'error')} in the source first. Live and the preview keep the rows they have.`;

/** What an accepted table holds, in one sentence. */
export function acceptedText({ rows, omitted }: RedirectCheck): string {
  const ready = `${rowsOf(rows)} ${rows === 1 ? 'is' : 'are'} ready`;
  if (omitted === 0) return `No problem: ${ready}.`;
  return `${ready}. ${rowsOf(omitted)} ${omitted === 1 ? 'is' : 'are'} left out.`;
}

/** "Not checked yet: chains, targets. Sources must be unique."; null when every stage ran. */
export function skippedText({ skipped }: RedirectCheck): string | null {
  if (skipped.length === 0) return null;
  const stages = skipped.map(({ stage }) => stage).join(', ');
  return `Not checked yet: ${stages}. ${skipped[0]!.reason}`;
}

const isFolderTarget = (destination: string | null): boolean => destination?.includes('/*') ?? false;

/** What a folder rule reaches, as the line that opens its details. */
export function coverageTitle({ destination }: RedirectRow, coverage: Coverage): string {
  if (destination === null) return 'Every address it matches is gone';
  if (!isFolderTarget(destination)) return coverage.pages > 0 ? 'Its page is there' : 'Its page is missing';
  const atLeast = coverage.pagesAtLeast ? 'at least ' : '';
  return `Reaches ${atLeast}${many(coverage.pages, 'page')}`;
}

export interface CoverageLine {
  text: string;
  paths: string[];
}

/** The other counts of a folder rule, each with up to five addresses. */
export function coverageLines(coverage: Coverage): CoverageLine[] {
  const { pagesStaying, exactWins, omitted, staying, exceptions, suppressed } = coverage;
  const wins = pagesStaying === 1 ? 'wins' : 'win';
  const stay = `${many(pagesStaying, 'page stays', 'pages stay')} at the old address and ${wins}`;
  const exact = `${many(exactWins, 'row for one address wins', 'rows for one address win')} over this rule`;
  const left = `${many(omitted, 'left-out row keeps', 'left-out rows keep')} its address without an answer`;
  return [
    ...(pagesStaying > 0 ? [{ text: stay, paths: staying }] : []),
    ...(exactWins > 0 ? [{ text: exact, paths: exceptions }] : []),
    ...(omitted > 0 ? [{ text: left, paths: suppressed }] : []),
  ];
}

/** "Pages reached: at least 12" */
export const reachedText = ({ pages, pagesAtLeast }: Coverage): string =>
  `Pages reached: ${pagesAtLeast ? 'at least ' : ''}${numberOf(pages)}`;

/** Said when the sample was cut. */
export const cutText = ({ pagesAtLeast, candidatesChecked }: Coverage): string | null =>
  pagesAtLeast ? `The server checked ${numberOf(candidatesChecked ?? 0)} addresses; more may work.` : null;

/** Why a list of rows is empty. */
export function noRowsText(view: RowsView, find: string): string {
  if (find !== '') return `No row has “${find}” in an address. Capitals matter.`;
  if (view === 'changes') return 'No changes: the preview and live have the same rows.';
  return view === 'live' ? 'Live has no rows.' : 'The preview has no rows.';
}

/** "100 of 100,000" */
export const amountText = (shown: number, total: number): string => `${numberOf(shown)} of ${numberOf(total)}`;

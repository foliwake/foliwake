// The files that stand on no page, in words: which pages were looked at, what was not, and why there may be no list. It
// is never said that a file is of no use, or that it can go: a page nobody looked at may show it.
import type { MediaOnNoPage, NoPageRow, ReadRelease } from '../../api/media-types';
import { formatBytes } from '../storage/summary-texts';
import { nounOf } from './file-kind';

type Checked = Pick<MediaOnNoPage, 'live' | 'preview'>;

/** Said on demand, beside every list and every "none". */
export const NOT_LOOKED_AT = [
  'data fields, collection and model files, and narration files',
  'the code of the site',
  'branch previews, and sources that were never previewed',
  'drafts and working files on people’s computers',
  'former releases: making one live again can bring a file back into use',
  'addresses of files that somebody wrote by hand, here or on another site',
] as const;

export const NEW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const isNew = ({ current }: NoPageRow, now: number): boolean => now - Date.parse(current.at) < NEW_DAYS * DAY_MS;

function bySize(a: NoPageRow, b: NoPageRow): number {
  return b.current.bytes - a.current.bytes || (a.path < b.path ? -1 : 1);
}

/** The largest first; those of the last days apart, since their page may not be previewed yet. */
export function apart(items: readonly NoPageRow[], now: number): { older: NoPageRow[]; newer: NoPageRow[] } {
  const sorted = [...items].sort(bySize);
  return { older: sorted.filter((item) => !isNew(item, now)), newer: sorted.filter((item) => isNew(item, now)) };
}

const numberOf = (n: number): string => n.toLocaleString('en-US');

const pagesOf = (pages: number, where: string): string =>
  `${numberOf(pages)} ${pages === 1 ? 'page' : 'pages'} of ${where}`;

/** "Looked at 12 pages of the live site and 14 pages of the preview" */
function lookedText({ live, preview }: Checked): string {
  const places = [
    ...(live.pages ? [pagesOf(live.pages, 'the live site')] : []),
    ...(preview.pages ? [pagesOf(preview.pages, 'the preview')] : []),
  ];
  return `Looked at ${places.join(' and ')}`;
}

/** What there was to look at only in one place. */
function missingText({ live, preview }: Checked): string {
  if (!live.pages) return live.state === 'none' ? ' Nothing is published yet.' : ' The live site has no page yet.';
  if (!preview.pages) return preview.state === 'none' ? ' There is no preview yet.' : ' The preview has no page.';
  return '';
}

const isUnread = ({ state }: ReadRelease): boolean => state === 'unread';

/** Why nothing can be said of any file, after "No list:"; null: there is a list. */
export function noListText(told: MediaOnNoPage): string | null {
  const { live, preview, total } = told;
  const unread = [...(isUnread(live) ? ['the live site'] : []), ...(isUnread(preview) ? ['the preview'] : [])];
  if (unread.length > 0) return `${unread.join(' and ')} could not be read, and any file may stand there.`;
  const isPart = !told.complete && !isCut(told);
  if (total === null || isPart) return 'the server could not tell which files stand on no page.';
  if (live.pages || preview.pages) return null;
  return 'the site has no page yet, live or in the preview, so there was nothing to look at.';
}

/** How many there are, and on which pages none of them was found. */
export function foundText(told: MediaOnNoPage): string {
  const total = told.total ?? told.items.length;
  const noun = nounOf(told.items);
  const these = total === 1 ? `this ${noun}` : `these ${numberOf(total)} ${noun}s`;
  // Of a list that is cut, nobody knows what the rest are.
  const files = isCut(told) ? `${numberOf(total)} files` : these;
  return `${lookedText(told)}: no reference to ${files} was found.${missingText(told)}`;
}

/** What an empty answer means: `items` is how many files the selection has, null when that is not known. */
export function noneText(told: Checked, items: number | null, isWhole: boolean): string {
  const where = isWhole ? 'in Media' : 'of this selection';
  const none = `no file ${where} was found without a reference there`;
  const said = items === null ? none : `every file ${where} is on at least one of them`;
  return `${lookedText(told)}: ${said}.${missingText(told)}`;
}

export const isCut = ({ total, items }: MediaOnNoPage): boolean => total !== null && total > items.length;

/** After "This list is cut:". */
export const cutText = ({ total, items }: MediaOnNoPage): string =>
  `the server names the ${numberOf(items.length)} with the oldest current version of ` +
  `${numberOf(total ?? 0)}. Narrow it by folder, kind or tag.`;

/** The sizes added up, and what that number is not. */
export function sumText({ bytes, total }: MediaOnNoPage): string {
  const sum = formatBytes(bytes ?? 0);
  if (total === 1) return `Its current version has ${sum}. Earlier versions are not counted.`;
  return (
    `The current versions together: ${sum}. That is not the space they take: earlier versions are not counted, and ` +
    'two files may have the same bytes.'
  );
}

// The words of a picture that two people changed at once: a three-way merge against the version this person started
// from, field by field; the alt text language by language, the tags as what was added and removed. What only one of
// them touched is taken over. What both changed differently is a conflict, which the person decides.
import type { AltText, MediaEdit, MediaItem } from '../../api/media-types';
import { type AltRow, altOf, altProblem, altRows, isAltMissing, isDecorative, isSameAlt } from './alt-rows';

export type Words = Pick<MediaItem, 'title' | 'alt' | 'tags'>;

/** What the form holds: the words as they are typed. */
export interface DraftWords {
  title: string;
  rows: AltRow[];
  /** The picture needs no alt text; the rows do not count then. */
  isDecoration: boolean;
  tags: string[];
}

/** Both changed the same thing differently: `theirs` is null when the other person removed it. */
export interface WordConflict {
  field: 'title' | 'alt';
  /** The language of an alt text; '' for one without a language. */
  language: string;
  theirs: string | null;
}

export interface MergedWords {
  draft: DraftWords;
  conflicts: WordConflict[];
}

export const draftOf = ({ title, alt, tags }: Words): DraftWords => ({
  title,
  rows: altRows(alt),
  isDecoration: isDecorative(alt),
  tags: [...tags],
});

const isUnwritten = (rows: readonly AltRow[]) => rows.every(({ text }) => text.trim() === '');

/** "Nobody said what it shows", as an edit says it: no text in any language. An empty text means decoration. */
const NO_ALT: AltText = {};

/**
 * The alt text a draft makes on a picture whose alt text is `base`. Only the box makes a picture decoration; rows
 * without a word, never written or cleared, say that nobody described it.
 */
export function altOfDraft(base: AltText, { rows, isDecoration }: DraftWords): AltText {
  if (isDecoration) return isDecorative(base) ? base : '';
  if (isUnwritten(rows)) return isAltMissing(base) ? base : NO_ALT;
  return altOf(rows);
}

const isSameTags = (a: readonly string[], b: readonly string[]): boolean =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** Only what differs from the picture; a field nobody touched here is never sent. */
export function editOf(item: Words, draft: DraftWords): MediaEdit {
  const alt = altOfDraft(item.alt, draft);
  const title = draft.title.trim();
  return {
    ...(title === item.title ? {} : { title }),
    ...(alt === null || isSameAlt(alt, item.alt) ? {} : { alt }),
    ...(isSameTags(draft.tags, item.tags) ? {} : { tags: draft.tags }),
  };
}

type AltMap = Record<string, string>;

/** Every alt text by its language; a text without one under ''. */
function mapOf(alt: AltText): AltMap {
  if (alt === null) return {};
  return typeof alt === 'string' ? { '': alt } : alt;
}

type Picked = { value: string | undefined; isConflict: boolean };

/** One value of a three-way merge; undefined: not there. */
function pick(base: string | undefined, mine: string | undefined, theirs: string | undefined): Picked {
  if (mine === base || mine === theirs) return { value: theirs, isConflict: false };
  return { value: mine, isConflict: theirs !== base };
}

function mergeAltMaps(base: AltMap, mine: AltMap, theirs: AltMap) {
  const rows: AltRow[] = [];
  const conflicts: WordConflict[] = [];
  for (const language of new Set([...Object.keys(theirs), ...Object.keys(mine), ...Object.keys(base)])) {
    const { value, isConflict } = pick(base[language], mine[language], theirs[language]);
    if (isConflict) conflicts.push({ field: 'alt', language, theirs: theirs[language] ?? null });
    if (value !== undefined) rows.push({ language, text: value });
  }
  return { rows, conflicts };
}

type AltDraft = Pick<DraftWords, 'rows' | 'isDecoration'>;

function mergeAlt(base: AltText, draft: DraftWords, theirs: AltText): AltDraft & { conflicts: WordConflict[] } {
  const mine: AltDraft = { rows: draft.rows, isDecoration: draft.isDecoration };
  if (isSameAlt(theirs, base)) return { ...mine, conflicts: [] };
  const isTyped = !draft.isDecoration && altProblem(draft.rows) !== null;
  if (!isTyped && isSameAlt(altOfDraft(base, draft), base)) {
    return { rows: altRows(theirs), isDecoration: isDecorative(theirs), conflicts: [] };
  }
  // "Decoration", half-typed rows, and one text without a language beside texts by language are about the whole alt
  // text: they cannot be merged language by language.
  const isOtherForm = typeof altOf(draft.rows) !== typeof theirs;
  if (isTyped || draft.isDecoration || isDecorative(theirs) || theirs === null || isOtherForm) {
    if (!isTyped && isSameAlt(altOfDraft(base, draft), theirs)) return { ...mine, conflicts: [] };
    const all = Object.entries(mapOf(theirs)).map(([language, text]) => (language ? `${language}: ${text}` : text));
    return { ...mine, conflicts: [{ field: 'alt', language: '*', theirs: all.join('\n') || null }] };
  }
  const { rows, conflicts } = mergeAltMaps(mapOf(base), mapOf(altOf(draft.rows)), mapOf(theirs));
  return { rows: rows.length === 0 ? altRows(null) : rows, isDecoration: false, conflicts };
}

/** The tags of the newest picture, without those removed here and with those added here. */
function mergeTags(base: readonly string[], mine: readonly string[], theirs: readonly string[]): string[] {
  const added = mine.filter((tag) => !base.includes(tag) && !theirs.includes(tag));
  const removed = new Set(base.filter((tag) => !mine.includes(tag)));
  return [...theirs.filter((tag) => !removed.has(tag)), ...added];
}

/** The draft, typed on `base`, on top of `theirs`, the newest words. */
export function mergeWords(base: Words, draft: DraftWords, theirs: Words): MergedWords {
  const title = pick(base.title, draft.title, theirs.title);
  const { conflicts: altConflicts, ...alt } = mergeAlt(base.alt, draft, theirs.alt);
  const titleConflict: WordConflict = { field: 'title', language: '', theirs: theirs.title };
  return {
    draft: { title: title.value!, ...alt, tags: mergeTags(base.tags, draft.tags, theirs.tags) },
    conflicts: [...(title.isConflict ? [titleConflict] : []), ...altConflicts],
  };
}

/** What the other person's words say where a conflict is; null when it is not there. */
function theirsAt({ field, language }: WordConflict, theirs: Words): string | null {
  return field === 'title' ? theirs.title : (mapOf(theirs.alt)[language] ?? null);
}

function mineAt({ field, language }: WordConflict, draft: DraftWords): string | null {
  if (field === 'title') return draft.title;
  return draft.rows.find((row) => row.language === language)?.text ?? null;
}

/**
 * The merge on top of an even newer picture, while conflicts of the last one wait to be decided: they stay open, with
 * the newest words of the other person, until both say the same.
 */
export function mergeAgain(base: Words, draft: DraftWords, open: readonly WordConflict[], theirs: Words): MergedWords {
  const merged = mergeWords(base, draft, theirs);
  const isNew = (old: WordConflict) =>
    !merged.conflicts.some((each) => each.field === old.field && each.language === old.language);
  const isWhole = merged.conflicts.some(({ field, language }) => field === 'alt' && language === '*');
  const kept = open.filter(isNew).flatMap((old) => {
    if (old.field === 'alt' && isWhole) return []; // the newer one is about every text
    if (old.language === '*') return [old];
    const now = theirsAt(old, theirs);
    return now === mineAt(old, merged.draft) ? [] : [{ ...old, theirs: now }];
  });
  return { draft: merged.draft, conflicts: [...merged.conflicts, ...kept] };
}

/** The draft with the other person's words where they conflict. */
export function takeTheirs(draft: DraftWords, conflict: WordConflict, theirs: Words): DraftWords {
  if (conflict.field === 'title') return { ...draft, title: theirs.title };
  if (conflict.language === '*') return { ...draft, rows: altRows(theirs.alt), isDecoration: isDecorative(theirs.alt) };
  // An empty row without a language only stands for "nothing written yet".
  const written = draft.rows.filter(({ language, text }) => language !== '' || text !== '');
  const others = written.filter(({ language }) => language !== conflict.language);
  const rows = conflict.theirs === null ? others : [...others, { language: conflict.language, text: conflict.theirs }];
  return { ...draft, rows: rows.length === 0 ? altRows(null) : rows };
}

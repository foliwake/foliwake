// Alt text as a person edits it: one row without a language, or one row for each language.
import type { AltText } from '../../api/media-types';

export interface AltRow {
  /** A language code (`en`, `pt-BR`); '' for a text that has none. */
  language: string;
  text: string;
}

const LANGUAGE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;

export function altRows(alt: AltText): AltRow[] {
  if (alt === null || typeof alt === 'string') return [{ language: '', text: alt ?? '' }];
  const rows = Object.entries(alt).map(([language, text]) => ({ language, text }));
  return rows.length === 0 ? [{ language: '', text: '' }] : rows;
}

/** Why the rows cannot be saved; null when they can. */
export function altProblem(rows: readonly AltRow[]): string | null {
  const languages = rows.map(({ language }) => language.trim());
  if (rows.length === 1 && languages[0] === '') return null;
  if (languages.some((language) => language === '')) return 'With several texts, every text needs a language.';
  if (!languages.every((language) => LANGUAGE.test(language)))
    return 'Write a language as a code, such as en or pt-BR.';
  return new Set(languages).size === languages.length ? null : 'Each language can have one text.';
}

/** The alt text the rows make: a plain text, or a text for each language. */
export function altOf(rows: readonly AltRow[]): string | Record<string, string> {
  const [only] = rows;
  if (rows.length === 1 && only && only.language.trim() === '') return only.text;
  return Object.fromEntries(rows.map(({ language, text }) => [language.trim(), text]));
}

export interface AltState {
  tone: 'good' | 'neutral' | 'warning';
  label: string;
}

/** Whether nobody said what the picture shows, as the server's filter finds it (src/core/media/read.ts). */
export const isAltMissing = (alt: AltText): boolean =>
  alt === null || (typeof alt !== 'string' && Object.keys(alt).length === 0);

/** Whether somebody said that the picture is decoration: its alt text is there, and empty in every language. */
export function isDecorative(alt: AltText): boolean {
  if (alt === null || isAltMissing(alt)) return false;
  return typeof alt === 'string' ? alt === '' : Object.values(alt).every((text) => text === '');
}

/** What a list says of an alt text. */
export function altState(alt: AltText): AltState {
  if (alt === null || isAltMissing(alt)) return { tone: 'warning', label: 'Missing' };
  if (isDecorative(alt)) return { tone: 'neutral', label: 'Decorative' };
  if (typeof alt === 'string') return { tone: 'good', label: 'Set' };
  const written = Object.entries(alt).filter(([, text]) => text !== '');
  return { tone: 'good', label: written.map(([language]) => language.toUpperCase()).join(' · ') };
}

/** One alt text for the dashboard's own picture of the item: its first written one, else its title. */
export function spokenAlt(alt: AltText, title: string): string {
  const texts = typeof alt === 'string' ? [alt] : Object.values(alt ?? {});
  return texts.find((text) => text !== '') ?? title;
}

/** One form of each alt text; the two ways to have none are the same. */
const sorted = (alt: AltText): AltText =>
  alt === null || isAltMissing(alt)
    ? null
    : typeof alt === 'string'
      ? alt
      : Object.fromEntries(Object.entries(alt).sort());

export const isSameAlt = (a: AltText, b: AltText): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

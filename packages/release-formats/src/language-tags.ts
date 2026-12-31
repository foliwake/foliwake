// The language tags of `languages` in site.yaml: whom a folder of the site is for. A tag is a language, with an
// optional script and an optional country, as the search engines read `hreflang`: `de`, `zh-Hant`, `en-GB`,
// `sr-Latn-RS`. A page's own `lang` says what its text is written in; `speaksFor` holds the two together.
import { LANGUAGE_CODES, REGION_CODES, SCRIPT_CODES } from './language-codes.js';

const LANGUAGES = new Set(LANGUAGE_CODES.split(' '));
const SCRIPTS = new Set(SCRIPT_CODES.split(' '));
const REGIONS = new Set(REGION_CODES.split(' '));

/** A tag in its one spelling: `en-GB`, `zh-Hant`, `sr-Latn-RS`. */
export interface AudienceTag {
  tag: string;
  language: string;
  script: string | null;
}

export type AudienceTagRead =
  { audience: AudienceTag; problem?: undefined } | { audience?: undefined; problem: string };

const SHAPE = /^([a-z]{2})(?:-([a-z]{4}))?(?:-([a-z]{2}))?$/i;
const titleCase = (text: string): string => text[0]!.toUpperCase() + text.slice(1).toLowerCase();

/** The tag `value` names, in its one spelling, or why it is none. Capitals do not matter. */
export function readAudienceTag(value: unknown): AudienceTagRead {
  const match = typeof value === 'string' ? SHAPE.exec(value) : null;
  if (match === null) {
    return { problem: 'must be a language with an optional script and country, such as de, zh-Hant or en-GB' };
  }
  const language = match[1]!.toLowerCase();
  const script = match[2] === undefined ? null : titleCase(match[2]);
  const region = match[3] === undefined ? null : match[3].toUpperCase();
  if (!LANGUAGES.has(language)) return { problem: `names no language: ${language} is not an ISO 639-1 code` };
  if (script !== null && !SCRIPTS.has(script))
    return { problem: `names no script: ${script} is not an ISO 15924 code` };
  if (region !== null && !REGIONS.has(region)) {
    return { problem: `names no country: ${region} is not an ISO 3166-1 code` };
  }
  const tag = [language, script, region].filter((part) => part !== null).join('-');
  return { audience: { tag, language, script } };
}

/** The script a page's `lang` names, when its second part is one: `sr-Latn-RS` has `Latn`, `en-GB` none. */
function scriptOf(lang: string): string | null {
  const second = lang.split('-')[1];
  return second !== undefined && /^[a-z]{4}$/i.test(second) ? titleCase(second) : null;
}

/**
 * Whether a page written in `lang` may stand for `audience`: the same language, and the same script when the audience
 * names one. Countries are not compared: `lang: en` is right for `en-GB`, and so is `en-US` text sent there on purpose.
 */
export function speaksFor(lang: string, audience: AudienceTag): boolean {
  const language = lang.split('-')[0]!.toLowerCase();
  if (language !== audience.language) return false;
  return audience.script === null || scriptOf(lang) === audience.script;
}

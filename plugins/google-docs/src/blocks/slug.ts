// The default ID of a slide: a slug of its heading text ("like EDS"), transliterated to ASCII so it reads the
// same in every address bar, and made unique on the page. The rules and how they differ from EDS are on
// slugOf. Pure: no I/O.

const CYRILLIC: Readonly<Record<string, string>> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'kh',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
  і: 'i',
  ї: 'yi',
  є: 'ye',
  ґ: 'g',
  ў: 'u',
};

const GEORGIAN: Readonly<Record<string, string>> = {
  ა: 'a',
  ბ: 'b',
  გ: 'g',
  დ: 'd',
  ე: 'e',
  ვ: 'v',
  ზ: 'z',
  თ: 't',
  ი: 'i',
  კ: 'k',
  ლ: 'l',
  მ: 'm',
  ნ: 'n',
  ო: 'o',
  პ: 'p',
  ჟ: 'zh',
  რ: 'r',
  ს: 's',
  ტ: 't',
  უ: 'u',
  ფ: 'p',
  ქ: 'k',
  ღ: 'gh',
  ყ: 'q',
  შ: 'sh',
  ჩ: 'ch',
  ც: 'ts',
  ძ: 'dz',
  წ: 'ts',
  ჭ: 'ch',
  ხ: 'kh',
  ჯ: 'j',
  ჰ: 'h',
};

/** The longest slug, so `-<n>` still fits the 64 characters of an ID. */
export const SLUG_MAX = 56;
/** The slug of a heading without a single letter. */
export const SLUG_EMPTY = 'slide';

const transliterated = (text: string): string => [...text].map((c) => CYRILLIC[c] ?? GEORGIAN[c] ?? c).join('');

const withoutAccents = (text: string): string => text.normalize('NFKD').replace(/\p{M}+/gu, '');

/**
 * The slug of a heading's text (not yet made unique on the page).
 *
 * Adobe's EDS pipeline (adobe/helix-html-pipeline src/utils/id-slugger.js) slugs a heading with github-slugger
 * 2.0.0: lower case, punctuation and symbols removed, each space a `-`, Unicode letters kept; then a leading
 * number with its hyphens dropped (`1-intro` → `intro`), and a repeated slug numbered `-1`, `-2`, … in document
 * order. Foliwake differs where its IDs need it (they are URL fragments `#…` and answer-ID-grammar names:
 * a letter first, then up to 63 letters, digits, `_` or `-`, content/schemas.ts OPTION_ID_PATTERN):
 *   - Cyrillic is transliterated to Latin (a simplified BGN/PCGN romanization: ж zh, х kh, ц ts, ч ch, ш sh,
 *     щ shch, ю yu, я ya, й y, ё e, ъ and ь dropped), Georgian by the national system of 2002 without its
 *     apostrophes (ჟ zh, ღ gh, ყ q, შ sh, ჩ/ჭ ch, ც/წ ts, ძ dz, ხ kh, ჯ j); accented Latin letters lose their
 *     accents; any other letter is dropped, so an ID is ASCII and reads the same in every address bar;
 *     «Лейка полна — поливайте» → `leyka-polna-polivayte`;
 *   - runs of `-` become one, and none is left at either end (github-slugger keeps `a--b` for `a — b`);
 *   - everything up to the first letter goes (`2.1 Грядки` → `gryadki`), so the ID starts with a letter;
 *   - at most 56 characters, cut after a whole word (room for a `-<n>`);
 *   - a heading with no letter at all gets `slide`;
 *   - the second slide with the same slug gets `-2`, the third `-3` (EDS: `-1`, `-2`), and a slug never takes
 *     an ID an author typed (`{#id}`) anywhere on the page (uniqueSlug).
 */
export function slugOf(text: string): string {
  const ascii = withoutAccents(transliterated(text.toLowerCase()));
  const slug = ascii
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]+/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z]+/, '');
  const short = shortened(slug).replace(/[-_]+$/, '');
  return short === '' ? SLUG_EMPTY : short;
}

/** At most SLUG_MAX characters, cut after a whole word when there is one. */
function shortened(slug: string): string {
  if (slug.length <= SLUG_MAX) return slug;
  const cut = slug.slice(0, SLUG_MAX + 1).lastIndexOf('-');
  return slug.slice(0, cut > 0 ? cut : SLUG_MAX);
}

/**
 * The slug made unique: itself when free, else the first free `<slug>-<n>`, n ≥ 2. The caller adds it to `taken`.
 */
export function uniqueSlug(slug: string, taken: ReadonlySet<string>): string {
  if (!taken.has(slug)) return slug;
  let n = 2;
  while (taken.has(`${slug}-${n}`)) {
    n += 1;
  }
  return `${slug}-${n}`;
}

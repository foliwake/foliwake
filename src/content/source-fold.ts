// A page source as its author reads it. What looks like one mark is written in many ways: with no-break and zero-width
// characters, full-width and accented letters, letters of other alphabets, character references and backslashes. Here
// they are folded to plain lower-case text, and each character of it knows its place in the source.

/** `offsets`: for each character of `text` its place in the source, and the end of the source as the last one. */
export interface FoldedSource {
  text: string;
  offsets: readonly number[];
  /** The characters of `text` that have a backslash before them in the source. */
  escaped: ReadonlySet<number>;
}

/** Letters and signs that look like the ones of a mark and that no Unicode normalisation brings together. */
const LOOK_ALIKES: ReadonlyArray<readonly [string, string]> = [
  ['a', 'аαɑᴀꭺ⍺'],
  ['b', 'вβʙƅь'],
  ['c', 'сϲᴄⲥↄҫȼ'],
  ['d', 'ԁᴅɗ'],
  ['e', 'еεєᴇҽ℮ɛ'],
  ['f', 'ꜰƒϝ'],
  ['g', 'ɡցɢ'],
  ['h', 'һհʜн'],
  ['i', 'іιıɩɪӏ'],
  ['j', 'јϳᴊ'],
  ['k', 'кκᴋ'],
  ['l', 'ʟǀ'],
  ['m', 'мᴍ'],
  ['n', 'ոɴη'],
  ['o', 'оοօσᴏჿ'],
  ['p', 'рρᴘ'],
  ['q', 'ԛգ'],
  ['r', 'гᴦʀ'],
  ['s', 'ѕꜱʂտς'],
  ['t', 'тτᴛ'],
  ['u', 'υսʋᴜ'],
  ['v', 'ѵνᴠ'],
  ['w', 'ԝѡᴡω'],
  ['x', 'хχ'],
  ['y', 'уүγʏ'],
  ['z', 'ᴢʐ'],
  ['{', '❴⦃⎨'],
  ['}', '❵⦄⎬'],
  ['=', '꞊═⹀゠'],
  [':', 'ː˸∶։׃꞉'],
  ['.', '·‧۔。'],
  ['!', 'ǃⵑ'],
  ['-', '−'],
];
const PLAIN = new Map(LOOK_ALIKES.flatMap(([plain, others]) => [...others].map((other) => [other, plain] as const)));

/** The named character references that can write a part of a mark. */
const NAMED_REFERENCES: Readonly<Record<string, string>> = {
  lbrace: '{',
  lcub: '{',
  rbrace: '}',
  rcub: '}',
  equals: '=',
  colon: ':',
  period: '.',
  excl: '!',
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  shy: '',
  zwnj: '',
  zwj: '',
  tab: ' ',
};

// A plain run, a backslash before punctuation, a character reference, or any other character.
const PIECES = /([\t\n\r -%'-[\]-~]+)|\\([!-/:-@[-`{-~])|&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,10}));|([^])/giu;
const COMBINING_OR_UNSEEN = /[\p{M}\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}]/gu;
const MAX_CODE_POINT = 0x10ffff;

const foldedCharacters = new Map<string, string>();

function foldedCharacter(character: string): string {
  const known = foldedCharacters.get(character);
  if (known !== undefined) return known;
  const plain = character.normalize('NFKD').toLowerCase().normalize('NFKD');
  const seen = plain.replace(COMBINING_OR_UNSEEN, '').replace(/\p{Z}/gu, ' ');
  const folded = [...seen].map((each) => PLAIN.get(each) ?? each).join('');
  foldedCharacters.set(character, folded);
  return folded;
}

/** What a character reference stands for; itself when that is no part of a mark. */
function referenced(reference: string, decimal?: string, hex?: string, name?: string): string {
  if (name !== undefined) return NAMED_REFERENCES[name.toLowerCase()] ?? reference.toLowerCase();
  const code = decimal === undefined ? Number.parseInt(hex ?? '', 16) : Number(decimal);
  return code <= MAX_CODE_POINT ? foldedCharacter(String.fromCodePoint(code)) : '';
}

export function foldSource(source: string): FoldedSource {
  const parts: string[] = [];
  const offsets: number[] = [];
  const escaped = new Set<number>();
  const addFor = (text: string, offset: number): void => {
    parts.push(text);
    for (let n = 0; n < text.length; n += 1) offsets.push(offset);
  };
  for (const { 0: piece, 1: run, 2: sign, 3: decimal, 4: hex, 5: name, 6: other, index } of source.matchAll(PIECES)) {
    if (run !== undefined) {
      parts.push(run.toLowerCase());
      for (let n = 0; n < run.length; n += 1) offsets.push(index + n);
    } else if (sign !== undefined) {
      escaped.add(offsets.length);
      addFor(sign, index);
    } else if (other !== undefined) addFor(foldedCharacter(other), index);
    else addFor(referenced(piece, decimal, hex, name), index);
  }
  offsets.push(source.length);
  return { text: parts.join(''), offsets, escaped };
}

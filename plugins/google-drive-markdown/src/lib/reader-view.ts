// What a reader gets back from a google-drive-markdown page, as the engine parses and renders it
// (readerView), and the decodings a secret could hide behind (decodeEscapes, withoutHtml):
// the input of the credential checks in leaks.ts. Pure functions of the text; no secret here.
import remarkFrontmatter from 'remark-frontmatter';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { isMap, isPair, isScalar, isSeq, parseAllDocuments } from 'yaml';

/**
 * The named character references (HTML5, as the engine's Markdown parser decodes them through
 * micromark's character-entities) whose value is ASCII: the only ones that can rebuild an ASCII
 * secret. Generated from character-entities@2.0.2; every other reference decodes to non-ASCII.
 */
const ASCII_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  AMP: '&',
  DiacriticalGrave: '`',
  GT: '>',
  Hat: '^',
  LT: '<',
  NewLine: '\n',
  QUOT: '"',
  Tab: '\t',
  UnderBar: '_',
  VerticalLine: '|',
  amp: '&',
  apos: "'",
  ast: '*',
  bsol: '\\',
  colon: ':',
  comma: ',',
  commat: '@',
  dollar: '$',
  equals: '=',
  excl: '!',
  fjlig: 'fj',
  grave: '`',
  gt: '>',
  lbrace: '{',
  lbrack: '[',
  lcub: '{',
  lowbar: '_',
  lpar: '(',
  lsqb: '[',
  lt: '<',
  midast: '*',
  num: '#',
  percnt: '%',
  period: '.',
  plus: '+',
  quest: '?',
  quot: '"',
  rbrace: '}',
  rbrack: ']',
  rcub: '}',
  rpar: ')',
  rsqb: ']',
  semi: ';',
  sol: '/',
  verbar: '|',
  vert: '|',
});

/** One decoding pass: backslash escapes, numeric/hex/named character references, ASCII percent escapes. */
function decodeOnce(text: string) {
  return text
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/&#(?:([0-9]{1,7})|[xX]([0-9a-fA-F]{1,6}));/g, (whole, dec, hex) => {
      const code = dec !== undefined ? Number(dec) : Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&([A-Za-z][A-Za-z0-9]{0,31});/g, (whole, name) =>
      Object.hasOwn(ASCII_ENTITIES, name) ? (ASCII_ENTITIES[name] ?? whole) : whole,
    )
    .replace(/%([0-7][0-9a-fA-F])/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** `text` decoded until it no longer changes (at most 8 passes: nested or mixed escaping). */
export function decodeEscapes(text: string) {
  let out = text;
  for (let i = 0; i < 8; i += 1) {
    const next = decodeOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * `text` without HTML comments and tags (what a reader does not see of inline HTML), in linear time:
 * comments are cut with indexOf (a lazy `<!--[\s\S]*?-->` rescans the rest of the text for each
 * unclosed `<!--`); an unclosed comment is kept as text.
 */
export function withoutHtml(text: string) {
  let out = '';
  let at = 0;
  for (;;) {
    const open = text.indexOf('<!--', at);
    const close = open < 0 ? -1 : text.indexOf('-->', open + 4);
    if (close < 0) break;
    out += text.slice(at, open);
    at = close + 3;
  }
  return (out + text.slice(at)).replace(/<\/?[A-Za-z][^<>]*>/g, '');
}

/** The engine's own Markdown parser setup (src/content/page.ts: remark-parse + remark-frontmatter yaml). */
const markdownParser = unified().use(remarkParse).use(remarkFrontmatter, ['yaml']).freeze();
/** `text` without any whitespace. */
export const noSpace = (text: string) => text.replace(/\s+/g, '');

export type ReaderView = {
  visible: string;
  fragments: Set<string>;
  attributes: string[];
  yaml: string[];
  inner: Map<string, ReaderView>;
};

/** Adds the reader forms of `text` (with and without an ID suffix, a task prefix, removed render syntax). */
function addFragments(fragments: Set<string>, text: string): void {
  const suffixless = text.replace(ID_SUFFIX, '');
  const forms = [
    text,
    suffixless,
    text.replace(TASK_PREFIX, ''),
    suffixless.replace(TASK_PREFIX, ''),
    text.replace(RENDER_REMOVED, ''),
  ];
  for (const form of forms) {
    const bare = noSpace(form);
    if (bare) fragments.add(bare);
  }
}

/**
 * What a reader gets back from a Markdown document, as the engine parses it (character references
 * already decoded by the parser): `visible`, the whitespace-free concatenation, in document order,
 * of every text, inline code, code block, front-matter value and image alt text (link URLs, emphasis,
 * HTML tags, comments, footnote and line-break syntax are not part of it, so a secret split by them
 * is joined again); and `attributes`, every link/image/definition URL and title and every HTML node
 * value, each whitespace-free on its own.
 * `fragments`: every piece of text a reader of the rendered page may see, each whitespace-free on
 * its own — every text, inline code and code block (also without an ID suffix `{#…}` at its end
 * and a task marker `[ ]` / `[x]` at its start, where blocks-v2 rendering removes them, and,
 * conservatively, without every such marker), the text the engine generates (GENERATED_TEXT), every
 * image alt and every link/image title,
 * every HTML value with its tags removed, every YAML key and value of the front matter and of the
 * component fences, and the fragments of a YAML value that is itself Markdown (a component Markdown
 * field: its link text, emphasis…). Rendering places these in an order the Markdown does not show
 * (component schemas, block fields and captions), so markdownLeaks checks them in ANY order
 * (assembledFrom), never as one ordered stream.
 * `yaml`: every key and scalar value, DECODED (escapes such as `\xNN` or `\uNNNN` in quoted
 * scalars resolved), of the front matter and of every `component` fence (any letter case, as the
 * engine's page parser reads them, src/content/page.ts), parsed with the engine's YAML library and
 * options (src/content/yaml.ts YAML_OPTIONS).
 * `depth`: 1 inside a YAML value read as Markdown (not descended again).
 * `inner`: the view of each YAML string read as Markdown (depth 0 only), parsed once and reused by
 * markdownLeaks.
 */
export function readerView(markdown: string, depth = 0): ReaderView {
  const visible: string[] = [];
  const fragments = new Set<string>();
  const attributes: string[] = [];
  const yaml: string[] = [];
  const inner = new Map<string, ReaderView>();
  const fragment = (text: string) => addFragments(fragments, text);
  /** The strings of a front-matter or `component` fence YAML text (and, at depth 0, their Markdown views). */
  const visitYaml = (value: string) => {
    const strings = yamlStrings(value);
    yaml.push(...strings);
    for (const text of strings) {
      fragment(text);
      // A Markdown-valued field renders as Markdown: its reader text, not its syntax (any value
      // may be one: lists, headings, emphasis… so every value is read).
      if (depth === 0 && !inner.has(text)) {
        const view = readerView(text, 1);
        inner.set(text, view);
        for (const piece of view.fragments) {
          fragments.add(piece);
        }
      }
    }
  };
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return;
    const fence =
      node.type === 'code' &&
      typeof node.lang === 'string' &&
      node.lang.toLowerCase() === 'component' &&
      typeof node.value === 'string';
    if ((node.type === 'yaml' || fence) && typeof node.value === 'string') visitYaml(node.value);
    for (const key of ['url', 'title']) {
      if (typeof node[key] === 'string') attributes.push(noSpace(node[key]));
    }
    if (typeof node.title === 'string') fragment(node.title);
    if (node.type === 'html' && typeof node.value === 'string') {
      attributes.push(noSpace(node.value));
      fragment(withoutHtml(node.value));
    } else if (typeof node.value === 'string') {
      visible.push(noSpace(node.value));
      if (!fence && node.type !== 'yaml') fragment(node.value);
    }
    if (typeof node.alt === 'string') {
      visible.push(noSpace(node.alt));
      fragment(node.alt);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };
  try {
    visit(markdownParser.parse(markdown));
  } catch {
    // An unparsable document is still checked in its raw and decoded forms (leaks()).
  }
  for (const piece of [...fragments]) {
    const decoded = decodeEscapes(piece);
    if (decoded !== piece) fragments.add(decoded);
  }
  // Text the engine itself writes into a page (a question's summary and answer-line prefix, the
  // separator between correct answers) sits next to authored text too.
  for (const text of GENERATED_TEXT) {
    fragments.add(noSpace(text));
  }
  return { visible: visible.join(''), fragments, attributes, yaml, inner };
}

/**
 * Text the engine removes when it renders a blocks-v2 page: `{#…}` IDs and task markers (removed everywhere,
 * conservatively).
 */
const RENDER_REMOVED = /\{#[^{}]*\}|\[[ xX]\]/g;
/**
 * Where the engine actually removes them: an ID suffix at the end of a heading or answer text, a task marker at
 * the start of an answer.
 */
// (No leading whitespace in the pattern: fragments drop whitespace anyway, and a leading `[ \t]*`
// would retry at every space — quadratic on a long run of spaces.)
const ID_SUFFIX = /\{#[^{}]*\}[ \t]*$/;
const TASK_PREFIX = /^[ \t]*\[[ xX]\][ \t]*/;
/**
 * Every text the engine generates into a page (src/content/render.ts QUESTION_TEXT, LESSON_TEXT and
 * the answer separator); a test keeps this list equal to the engine's.
 */
export const GENERATED_TEXT = Object.freeze([
  'Ответ и пояснения',
  'Верный ответ: ',
  'Верные ответы: ',
  'Answer and explanation',
  'Correct answer: ',
  'Correct answers: ',
  'პასუხი და განმარტება',
  'სწორი პასუხი: ',
  'სწორი პასუხები: ',
  ', ',
]);

/** The engine's YAML options (src/content/yaml.ts YAML_OPTIONS). */
const YAML_OPTIONS = Object.freeze({
  version: '1.2' as const,
  schema: 'core',
  uniqueKeys: true,
  merge: false,
  prettyErrors: false,
  strict: true,
});

/**
 * Every decoded key and scalar of a YAML text, in every document (also of documents with
 * errors: what the parser could read is still checked). Bounded: at most 100 000 values.
 */
export function yamlStrings(text: string): string[] {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (out.length >= 100_000 || node === null || node === undefined) return;
    if (isScalar(node)) {
      if (node.value !== null && node.value !== undefined) out.push(String(node.value));
      if (typeof node.source === 'string') out.push(node.source);
    } else if (isMap(node) || isSeq(node)) {
      for (const item of node.items) {
        walk(item);
      }
    } else if (isPair(node)) {
      walk(node.key);
      walk(node.value);
    }
  };
  try {
    for (const doc of parseAllDocuments(text, YAML_OPTIONS)) {
      walk((doc as any).contents);
    }
  } catch {
    // Unparsable YAML: its source text is still checked by the other forms.
  }
  return out;
}

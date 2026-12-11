// Inline Markdown of model segments (doc-model.ts), and the three things that pass a document unescaped
// (the documented list, tested in test/plugins/google-docs/blocks-*.test.js):
//   1. an `{#id}` at the end of a heading or an answer (heading anchor, answer ID);
//   2. a correct-answer mark at the start of an answer: `[x]` / `[ ]` (synonyms ☑ ✓ ✔ ☒ and ☐; a Cyrillic х);
//   3. backticks around code (a monospace run, or a field whose definition says `format: code`).
import { escapeText, inlineCode, renderSegments } from '../convert.js';
import type { Segment } from './doc-model.js';

export interface Problem {
  message: string;
  fix: string;
}

// The lookbehind starts the blanks only where a run of them starts: without it the engine retries a long run
// of blanks from each of them, quadratic. Same matches.
export const ID_SUFFIX = /(?<![ \t\u000b])[ \t\u000b]*\{#([A-Za-z][A-Za-z0-9_-]{0,63})\}[ \t\u000b]*$/;
const LOOSE_ID = /\{#[^{}]*\}\s*$/;
const MARK = /^[ \t]*(\[[ xXхХ]\]|[☑✓✔☒☐])[ \t]*/;
const CHECKED = new Set(['[x]', '[X]', '[х]', '[Х]', '☑', '✓', '✔', '☒']);

/**
 * The inline Markdown of segments; images as `![alt](name)`. Everything else an author types is escaped by
 * renderSegments (convert.ts).
 */
export function renderInline(
  segments: Segment[],
  { heading = false }: { heading?: boolean } = {},
): { text: string; problems: Problem[] } {
  const parts = segments.map((s) =>
    s.kind === 'image' ? { kind: 'image' as const, markdown: imageMarkdown(s.alt, s.name, null) } : s,
  );
  return renderSegments(parts, heading);
}

/** `![alt](name "caption")`: alt and caption are author text, escaped; the name is the connector's own. */
export function imageMarkdown(alt: string, name: string, caption: string | null): string {
  const title = caption === null || caption === '' ? '' : ` "${caption.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  return `![${escapeText(alt)}](${name}${title})`;
}

/** The plain text of segments (images left out), line breaks as spaces; a no-break space stays one. */
export const plainOf = (segments: Segment[]): string =>
  segments
    .map((s) => (s.kind === 'text' ? s.text : ''))
    .join('')
    .replace(/[ \t\r\n\u000b]+/g, ' ')
    .replace(/^ | $/g, '');

/**
 * The trailing `{#id}` of segments, removed from them. `loose`: the text ends with braces that are not a
 * usable ID (or are split by formatting), reported by the caller.
 */
export function takeId(segments: Segment[]): { id: string | null; segments: Segment[]; loose: boolean } {
  const last = segments[segments.length - 1];
  if (last?.kind === 'text') {
    const match = ID_SUFFIX.exec(last.text);
    if (match) {
      const rest = { ...last, text: last.text.slice(0, match.index) };
      return { id: match[1] ?? null, segments: [...segments.slice(0, -1), rest], loose: false };
    }
  }
  return { id: null, segments, loose: LOOSE_ID.test(plainOf(segments)) };
}

/** The leading correct-answer mark of segments, removed from them: true (`[x]`), false (`[ ]`) or null (none). */
export function takeMark(segments: Segment[]): { correct: boolean | null; segments: Segment[] } {
  const index = segments.findIndex((s) => s.kind !== 'text' || s.text.trim() !== '');
  const first = segments[index];
  if (first?.kind !== 'text') return { correct: null, segments };
  const match = MARK.exec(first.text);
  if (!match) return { correct: null, segments };
  const rest = { ...first, text: first.text.slice(match[0].length) };
  const marked = [...segments.slice(0, index), rest, ...segments.slice(index + 1)];
  return { correct: CHECKED.has(match[1] ?? ''), segments: marked };
}

/** The whole text of segments as one code span (a field with `format: code`). */
export const codeOf = (segments: Segment[]): string => inlineCode(plainOf(segments));

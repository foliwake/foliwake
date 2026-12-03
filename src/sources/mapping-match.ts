// The `match` pattern of a source path mapping rule (content-source-plugins.md §5.1): its grammar, and
// whether it fits a document path, with the captured values. Pure: no I/O. The rules around it
// (`path`, `metadata`, the first rule that fits) are in mappings.ts.
//
// `match`: `/`-separated segments, one per segment of the document path, the last one the file name
// with its extension. A segment is `{**}` (zero or more whole segments, at most once) or literal text
// and placeholders: `{name}` captures one or more characters within the segment, `{*}` the same
// without a name, `{name:a|b|c}` captures exactly one of the listed texts (at most one such list per
// segment). Only `/`, `{` and `}` are special; there is no escape and no regular expression. Both
// sides are compared in Unicode NFC. Within a segment the first literal is anchored at the start, the
// last at the end, the ones between take their leftmost fit (the index globs' algorithm,
// @foliwake/release-formats/query segmentSplit); a list is tried value by value, in its order.

import { segmentSplit } from '@foliwake/release-formats/query';

export const MAPPING_LIMITS = Object.freeze({
  rules: 50,
  /** Characters of `match`. */
  matchChars: 300,
  /** Characters of a capture name. */
  nameChars: 32,
  /** Values of one `{name:a|b|c}` list. */
  choices: 20,
  /** Keys of one rule's `metadata`. */
  metadataKeys: 32,
  /** Characters of `note`. */
  noteChars: 500,
});

const NAME = /^[a-z][a-z0-9_]*$/;
export const NAME_RULE = `a lower-case letter, then lower-case letters, digits and _, at most ${MAPPING_LIMITS.nameChars} characters`;

/** Whether `text` is a capture name (also the rule for `metadata` keys, with page field names). */
export const isCaptureName = (text: string): boolean => NAME.test(text) && text.length <= MAPPING_LIMITS.nameChars;

/** A piece of a template: literal text, a capture (with its list of values in `match`), `{*}` or `{**}`. */
export type Token = { literal: string } | { name: string; choices?: string[] } | { any: true } | { anySegments: true };

// The list of `{name:a|b|c}` (the text after the colon), or a problem.
function choicesOf(name: string, list: string): string[] | string {
  const choices = list.split('|');
  if (choices.some((choice) => choice === '')) return `has an empty value in {${name}:${list}}: write the values between single "|"`;
  if (choices.length > MAPPING_LIMITS.choices) return `lists more than ${MAPPING_LIMITS.choices} values in {${name}:…}`;
  if (new Set(choices).size !== choices.length) return `lists a value twice in {${name}:${list}}`;
  return choices;
}

/** Splits a template into literal text and placeholders; a problem when a brace does not belong to one. */
export function tokenize(text: string): Token[] | string {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf('{', at);
    const close = text.indexOf('}', at);
    if (close !== -1 && (open === -1 || close < open)) return `has a "}" without its "{" (there is no escape: braces are only for placeholders)`;
    if (open === -1) {
      tokens.push({ literal: text.slice(at) });
      break;
    }
    if (open > at) tokens.push({ literal: text.slice(at, open) });
    const end = text.indexOf('}', open);
    if (end === -1 || text.slice(open + 1, end).includes('{')) return `has a "{" without its "}" (there is no escape: braces are only for placeholders)`;
    const inner = text.slice(open + 1, end);
    const colon = inner.indexOf(':');
    const name = colon === -1 ? inner : inner.slice(0, colon);
    if (inner === '*') tokens.push({ any: true });
    else if (inner === '**') tokens.push({ anySegments: true });
    else if (!isCaptureName(name)) return `has the placeholder {${inner}}: use {name} (${NAME_RULE}), {name:a|b|c}, {*} or {**}`;
    else if (colon === -1) tokens.push({ name });
    else {
      const choices = choicesOf(name, inner.slice(colon + 1));
      if (typeof choices === 'string') return choices;
      tokens.push({ name, choices });
    }
    at = end + 1;
  }
  return tokens;
}

/**
 * One compiled segment of `match`: the literal parts and, between them, the placeholders (a name, or
 * null for `{*}`), each with its list of values (null: any text).
 */
export type MatchSegment = '**' | { parts: string[]; names: Array<string | null>; choices: Array<string[] | null> };

/** `match` compiled: its segments and the names it captures, in order. */
export interface CompiledMatch {
  segments: MatchSegment[];
  names: string[];
}

/** `match` compiled, or a problem. */
export function compileMatch(match: string): CompiledMatch | string {
  if (match === '' || match.length > MAPPING_LIMITS.matchChars) return `must be a path pattern of 1 to ${MAPPING_LIMITS.matchChars} characters`;
  if (match.startsWith('/')) return 'is relative to the source: write it without a leading "/"';
  const segments: MatchSegment[] = [];
  const names: string[] = [];
  for (const raw of match.normalize('NFC').split('/')) {
    if (raw === '') return 'has an empty segment (// or a trailing /)';
    const tokens = tokenize(raw);
    if (typeof tokens === 'string') return tokens;
    if (tokens.some((t) => 'anySegments' in t)) {
      if (tokens.length > 1) return 'uses {**} inside a segment; {**} must be a whole segment';
      if (segments.includes('**')) return 'uses {**} more than once';
      segments.push('**');
      continue;
    }
    const parts = [''];
    const segmentNames: Array<string | null> = [];
    const choices: Array<string[] | null> = [];
    for (const [i, token] of tokens.entries()) {
      if ('literal' in token) {
        parts[parts.length - 1] += token.literal;
        continue;
      }
      if (i > 0 && !('literal' in tokens[i - 1])) return `has two placeholders in a row in segment "${raw}" (ambiguous: put literal text between them)`;
      if ('name' in token) {
        if (names.includes(token.name)) return `captures {${token.name}} twice`;
        names.push(token.name);
      }
      const list = 'choices' in token && token.choices ? token.choices : null;
      if (list !== null && choices.some((c) => c !== null)) return `has two lists of values in segment "${raw}" (at most one {name:a|b} per segment)`;
      segmentNames.push('name' in token ? token.name : null);
      choices.push(list);
      parts.push('');
    }
    segments.push({ parts, names: segmentNames, choices });
  }
  const last = segments[segments.length - 1];
  if (last === '**' || !last.parts[last.parts.length - 1].endsWith('.md')) {
    return 'must end with the file name of a Markdown document, ending in ".md" (e.g. "{lang}.md" or "index.md")';
  }
  return { segments, names };
}

type TextSegment = Exclude<MatchSegment, '**'>;

// Whether one segment fits, its lists ignored; its captures are added to `captures`.
function splitSegment(segment: Pick<TextSegment, 'parts' | 'names'>, text: string, captures: Map<string, string>): boolean {
  const offsets = segmentSplit(segment.parts, text, 1);
  if (offsets === null) return false;
  for (const [k, name] of segment.names.entries()) {
    if (name !== null) captures.set(name, text.slice(offsets[k] + segment.parts[k].length, offsets[k + 1]));
  }
  return true;
}

// Whether one segment fits; its captures are added to `captures`. A list is tried value by value: the
// value becomes literal text between its neighbours, so it is never a leftmost fit of other text. The
// list of the capture `relaxed` is not applied (it captures any text, as `{name}`).
function matchSegment(segment: TextSegment, text: string, captures: Map<string, string>, relaxed: string | null): boolean {
  const k = segment.choices.findIndex((choice) => choice !== null);
  if (k === -1 || segment.names[k] === relaxed) return splitSegment(segment, text, captures);
  for (const choice of segment.choices[k] ?? []) {
    const parts = [...segment.parts.slice(0, k), segment.parts[k] + choice + segment.parts[k + 1], ...segment.parts.slice(k + 2)];
    const names = segment.names.filter((_, i) => i !== k);
    if (!splitSegment({ parts, names }, text, captures)) continue;
    const name = segment.names[k];
    if (name !== null) captures.set(name, choice);
    return true;
  }
  return false;
}

/**
 * The captures of a document path (split into NFC segments) for compiled `match` segments, or null when
 * they do not fit it. `relaxed`: a capture whose list is not applied (`{name:a|b}` captures any text, as `{name}`).
 */
export function matchSegments(pattern: readonly MatchSegment[], segments: readonly string[], relaxed: string | null = null): Map<string, string> | null {
  const captures = new Map<string, string>();
  const star = pattern.indexOf('**');
  const head = star === -1 ? pattern : pattern.slice(0, star);
  const tail = star === -1 ? [] : pattern.slice(star + 1);
  if (star === -1 ? segments.length !== head.length : segments.length < head.length + tail.length) return null;
  const fits = (p: MatchSegment, text: string): boolean => p !== '**' && matchSegment(p, text, captures, relaxed);
  if (!head.every((p, i) => fits(p, segments[i]))) return null;
  const offset = segments.length - tail.length;
  if (!tail.every((p, i) => fits(p, segments[offset + i]))) return null;
  return captures;
}

/** The lists of `match` by capture name (only the captures that have one). */
export function choicesByName(pattern: readonly MatchSegment[]): Map<string, string[]> {
  const lists = new Map<string, string[]>();
  for (const segment of pattern) {
    if (segment === '**') continue;
    for (const [k, name] of segment.names.entries()) {
      const list = segment.choices[k];
      if (name !== null && list !== null) lists.set(name, list);
    }
  }
  return lists;
}

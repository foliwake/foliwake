// The ID of a slide heading and of an answer, wherever it comes from: typed `{#id}`, invisible named range,
// slug, vocabulary or place (rules on slideId and optionIds). What the author sees wins; a stored ID the reading
// cannot use is a warning, never an error: the author cannot see it. Every slide heading and answer is recorded
// as a slot (what `drive to-docs` stamps).
import type { Origin } from 'foliwake/plugin-api';

import type { ReadContext } from './doc-model.js';
import type { RangeEntry } from './named-ids.js';
import { slugOf, uniqueSlug } from './slug.js';

export type IdFrom = 'text' | 'range' | 'slug' | 'vocabulary' | 'ordinal';
/** `end`: the end index of the heading's or answer's paragraph (null when the document gives none). */
export interface IdSlot {
  kind: 'slide' | 'opt';
  id: string | null;
  from: IdFrom | null;
  end: number | null;
}
export interface Answer {
  visible: string | null;
  end: number | null;
  text: string;
}
export type Texts = Readonly<Record<string, string>>;
export interface IdValue {
  label?: Texts;
  alias?: Texts;
  variants?: readonly string[] | null;
}
export interface IdField {
  ids?: string;
  idValues?: Readonly<Record<string, IdValue>> | null;
}

interface Found {
  id: string | null;
  from: IdFrom | null;
}

/**
 * The ID of a slide heading (null: none at all, which the caller reports): the `{#id}` the author typed at the
 * end of the heading (`visible`), else its named range `fw1:slide:<id>` (named-ids.ts; no longer written, still
 * read), else a slug of the heading text (slug.ts, "like EDS"), unique on the page. A typed `{#id}` that differs
 * from the stored one is used, with a warning; a stored ID another slide already has is a warning too.
 * `text`: the heading's text (without the `{#id}`).
 */
export function slideId(
  ctx: ReadContext,
  part: { end: number | null; at: Origin },
  visible: string | null,
  text: string,
): string | null {
  const taken = new Set((ctx.slots ?? []).filter((s) => s.kind === 'slide').map((s) => s.id));
  let stored = oneStored(ctx, 'slide', part.end, part.at, 'This slide heading');
  if (stored !== null && visible === null && taken.has(stored)) {
    ctx.issues.warn(
      part.at,
      `Another slide already has the stored ID "${stored}"; this heading gets its own ID instead.`,
      null,
    );
    stored = null;
  }
  mismatch(ctx, visible, stored, part.at, 'This slide heading');
  const explicit = visible ?? stored;
  const id = explicit ?? slugIn(ctx, text, taken);
  const from = visible !== null ? 'text' : stored !== null ? 'range' : 'slug';
  record(ctx, { kind: 'slide', id, from, end: part.end });
  return id;
}

/** The heading's slug, unique among the slide IDs so far and the IDs typed anywhere on the page. */
function slugIn(ctx: ReadContext, text: string, slides: ReadonlySet<string | null>): string {
  const taken = new Set([...(ctx.typedIds ?? []), ...slides].filter((id) => id !== null));
  return uniqueSlug(slugOf(text), taken as Set<string>);
}

/**
 * The IDs of a field's answers, in order (`word`: the block's variant or argument): an answer's `{#id}`, else
 * its named range `fw1:opt:<id>`; when the field requires IDs (`ids: required`), else the block's vocabulary
 * (`idValues`: the answer's text is one of an ID's labels, case and punctuation ignored; an `alias` gives the ID
 * the block's variant uses; an ID `variantIds` lists names answers only in the variants that list it), else its
 * place `a<n>` (the first `a<k>`, k ≥ n, that no other answer of the field has).
 */
export function optionIds(
  ctx: ReadContext,
  field: IdField,
  word: string,
  answers: Answer[],
  at: Origin,
): Array<string | null> {
  const forbidden = field.ids === 'forbidden';
  const visible = new Set(answers.map((a) => a.visible).filter((id) => id !== null));
  const seen = new Set<string>();
  const explicit = answers.map((answer, i): Found => {
    const found = explicitOf(ctx, answer, i + 1, at, forbidden);
    if (found.from === 'range' && found.id !== null && (seen.has(found.id) || visible.has(found.id))) {
      ctx.issues.warn(
        at,
        `Answer ${i + 1}: another answer of this question already has the stored ID "${found.id}"; ` +
          'it gets its own ID instead.',
        null,
      );
      return { id: null, from: null };
    }
    if (found.id !== null) seen.add(found.id);
    return found;
  });
  const used = new Set(seen);
  const out = explicit.map((e, i): Found => {
    if (e.id !== null || field.ids !== 'required') return e;
    const known = vocabularyOf(field, word, answers[i]?.text ?? '');
    if (known !== null && !used.has(known)) return { id: known, from: 'vocabulary' as IdFrom };
    return { id: ordinal(used, i + 1), from: 'ordinal' as IdFrom };
  });
  out.forEach((e, i) => {
    if (e.id !== null) used.add(e.id);
    record(ctx, { kind: 'opt', id: e.id, from: e.from, end: answers[i]?.end ?? null });
  });
  return out.map((e) => e.id);
}

/** An answer's typed or stored ID. */
function explicitOf(ctx: ReadContext, answer: Answer, n: number, at: Origin, forbidden: boolean): Found {
  const stored = forbidden ? null : oneStored(ctx, 'opt', answer.end, at, `Answer ${n}`);
  mismatch(ctx, answer.visible, stored, at, `Answer ${n}`);
  if (answer.visible !== null) return { id: answer.visible, from: 'text' };
  return stored !== null ? { id: stored, from: 'range' } : { id: null, from: null };
}

/** The one stored ID of a paragraph (the first of several, with a warning). */
function oneStored(
  ctx: ReadContext,
  kind: 'slide' | 'opt',
  end: number | null,
  at: Origin,
  what: string,
): string | null {
  const ids = ctx.named?.at(kind, end) ?? [];
  if (ids.length > 1) {
    ctx.issues.warn(at, `${what} has ${ids.length} stored IDs (${ids.join(', ')}); "${ids[0]}" is used.`, null);
  }
  return ids[0] ?? null;
}

function mismatch(ctx: ReadContext, visible: string | null, stored: string | null, at: Origin, what: string): void {
  if (visible === null || stored === null || visible === stored) return;
  ctx.issues.warn(
    at,
    `${what} shows the ID {#${visible}}, but its stored ID is "${stored}"; the one shown is used.`,
    'Delete the {#…} text to use the stored ID.',
  );
}

function record(ctx: ReadContext, slot: IdSlot): void {
  if (ctx.slots) ctx.slots.push(slot);
}

/** The first `a<k>`, k ≥ n, no other answer of the field has. */
function ordinal(used: Set<string>, n: number): string {
  let k = n;
  while (used.has(`a${k}`)) {
    k += 1;
  }
  return `a${k}`;
}

/** Text compared with a label: lower case, no punctuation, spaces collapsed. */
const normal = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Whether an ID value names answers in this variant: one the definition's `variantIds` limits to some variants
 * (`variants`) names answers only there.
 */
const knownIn = (value: IdValue | undefined, word: string): boolean =>
  !value?.variants || value.variants.includes(word);

/** The ID whose label (any language) is the answer's text, as the block's variant names it; null: none or several. */
export function vocabularyOf(field: IdField, word: string, text: string): string | null {
  const wanted = normal(text);
  if (wanted === '' || !field.idValues) return null;
  const found = Object.entries(field.idValues).filter(
    ([, value]) => knownIn(value, word) && Object.values(value?.label ?? {}).some((label) => normal(label) === wanted),
  );
  if (found.length !== 1) return null;
  const [id, value] = found[0] as [string, { alias?: Readonly<Record<string, string>> }];
  return value.alias?.[word] ?? id;
}

/**
 * A warning for each stored ID that points at no slide heading or answer (its paragraph was deleted, or it was
 * pasted elsewhere). Called after the whole tab is read.
 */
export function warnUnused(ctx: ReadContext, at: Origin): void {
  const unused = ctx.named?.unused() ?? [];
  if (unused.length === 0) return;
  const names = [...new Set(unused.map((e: RangeEntry) => `fw1:${e.kind}:${e.id}`))].join(', ');
  ctx.issues.warn(
    at,
    `Stored IDs that point at no slide heading or answer (deleted with their text?): ${names}.`,
    null,
  );
}

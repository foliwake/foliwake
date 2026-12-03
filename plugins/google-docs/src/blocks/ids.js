// The ID of a slide heading and of an answer, wherever it comes from (invisible IDs):
//   - a slide: the `{#id}` the author typed at the end of the heading, else its named range `fw1:slide:<id>`
//     (named-ids.js; no longer written, still read), else a slug of the heading text (slug.js,
//     "like EDS"), unique on the page;
//   - an answer: its `{#id}`, else its named range `fw1:opt:<id>`; when the field requires IDs (`ids: required`),
//     else the block's vocabulary (`idValues`: the answer's text is one of an ID's labels, case and punctuation
//     ignored; an `alias` gives the ID the block's variant uses; an ID `variantIds` lists names answers only in
//     the variants that list it), else its place `a<n>` (the first `a<k>`, k ≥ n, that no other answer of the
//     field has).
// What the author sees wins: a typed `{#id}` that differs from the stored one is used, with a warning. A stored ID
// the reading cannot use (the same slide ID twice, two IDs on one paragraph) is a warning too, never an error:
// the author cannot see it. Every slide heading and answer is recorded as a slot (what `drive to-docs` stamps).

import { slugOf, uniqueSlug } from './slug.js';

/**
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {import('./doc-model.js').ReadContext} ReadContext
 * @typedef {'text' | 'range' | 'slug' | 'vocabulary' | 'ordinal'} IdFrom
 * @typedef {{ kind: 'slide' | 'opt', id: string | null, from: IdFrom | null, end: number | null }} IdSlot
 *   `end`: the end index of the heading's or answer's paragraph (null when the document gives none)
 * @typedef {{ visible: string | null, end: number | null, text: string }} Answer
 * @typedef {Readonly<Record<string, string>>} Texts
 * @typedef {{ label?: Texts, alias?: Texts, variants?: readonly string[] | null }} IdValue
 * @typedef {{ ids?: string, idValues?: Readonly<Record<string, IdValue>> | null }} IdField
 */

/**
 * The ID of a slide heading (null: none at all, which the caller reports).
 * @param {ReadContext} ctx @param {{ end: number | null, at: Origin }} part
 * @param {string | null} visible  the `{#id}` typed at the end of the heading
 * @param {string} text  the heading's text (without the `{#id}`)
 * @returns {string | null}
 */
export function slideId(ctx, part, visible, text) {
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

/**
 * The heading's slug, unique among the slide IDs so far and the IDs typed anywhere on the page.
 * @param {ReadContext} ctx @param {string} text @param {ReadonlySet<string | null>} slides
 */
function slugIn(ctx, text, slides) {
  const taken = new Set([...(ctx.typedIds ?? []), ...slides].filter((id) => id !== null));
  return uniqueSlug(slugOf(text), /** @type {Set<string>} */ (taken));
}

/**
 * The IDs of a field's answers, in order.
 * @param {ReadContext} ctx @param {IdField} field @param {string} word  the block's variant or argument
 * @param {Answer[]} answers @param {Origin} at
 * @returns {Array<string | null>}
 */
export function optionIds(ctx, field, word, answers, at) {
  const forbidden = field.ids === 'forbidden';
  const visible = new Set(answers.map((a) => a.visible).filter((id) => id !== null));
  /** @type {Set<string>} */
  const seen = new Set();
  const explicit = answers.map((answer, i) => {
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
  const out = explicit.map((e, i) => {
    if (e.id !== null || field.ids !== 'required') return e;
    const known = vocabularyOf(field, word, answers[i]?.text ?? '');
    if (known !== null && !used.has(known)) return { id: known, from: /** @type {IdFrom} */ ('vocabulary') };
    return { id: ordinal(used, i + 1), from: /** @type {IdFrom} */ ('ordinal') };
  });
  out.forEach((e, i) => {
    if (e.id !== null) used.add(e.id);
    record(ctx, { kind: 'opt', id: e.id, from: e.from, end: answers[i]?.end ?? null });
  });
  return out.map((e) => e.id);
}

/**
 * An answer's typed or stored ID.
 * @param {ReadContext} ctx @param {Answer} answer @param {number} n @param {Origin} at @param {boolean} forbidden
 * @returns {{ id: string | null, from: IdFrom | null }}
 */
function explicitOf(ctx, answer, n, at, forbidden) {
  const stored = forbidden ? null : oneStored(ctx, 'opt', answer.end, at, `Answer ${n}`);
  mismatch(ctx, answer.visible, stored, at, `Answer ${n}`);
  if (answer.visible !== null) return { id: answer.visible, from: 'text' };
  return stored !== null ? { id: stored, from: 'range' } : { id: null, from: null };
}

/**
 * The one stored ID of a paragraph (the first of several, with a warning).
 * @param {ReadContext} ctx @param {'slide' | 'opt'} kind @param {number | null} end
 * @param {Origin} at @param {string} what
 */
function oneStored(ctx, kind, end, at, what) {
  const ids = ctx.named?.at(kind, end) ?? [];
  if (ids.length > 1)
    ctx.issues.warn(at, `${what} has ${ids.length} stored IDs (${ids.join(', ')}); "${ids[0]}" is used.`, null);
  return ids[0] ?? null;
}

/**
 * @param {ReadContext} ctx @param {string | null} visible @param {string | null} stored
 * @param {Origin} at @param {string} what
 */
function mismatch(ctx, visible, stored, at, what) {
  if (visible === null || stored === null || visible === stored) return;
  ctx.issues.warn(
    at,
    `${what} shows the ID {#${visible}}, but its stored ID is "${stored}"; the one shown is used.`,
    'Delete the {#…} text to use the stored ID.',
  );
}

/** @param {ReadContext} ctx @param {IdSlot} slot */
function record(ctx, slot) {
  if (ctx.slots) ctx.slots.push(slot);
}

/** The first `a<k>`, k ≥ n, no other answer of the field has. @param {Set<string>} used @param {number} n */
function ordinal(used, n) {
  let k = n;
  while (used.has(`a${k}`)) k += 1;
  return `a${k}`;
}

/** Text compared with a label: lower case, no punctuation, spaces collapsed. @param {string} text */
const normal = (text) =>
  text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Whether an ID value names answers in this variant: one the definition's `variantIds` limits to some variants
 * (`variants`) names answers only there.
 * @param {IdValue | undefined} value @param {string} word
 */
const knownIn = (value, word) => !value?.variants || value.variants.includes(word);

/**
 * The ID whose label (any language) is the answer's text, as the block's variant names it; null: none or several.
 * @param {IdField} field @param {string} word @param {string} text
 */
export function vocabularyOf(field, word, text) {
  const wanted = normal(text);
  if (wanted === '' || !field.idValues) return null;
  const found = Object.entries(field.idValues).filter(
    ([, value]) => knownIn(value, word) && Object.values(value?.label ?? {}).some((label) => normal(label) === wanted),
  );
  if (found.length !== 1) return null;
  const [id, value] = /** @type {[string, { alias?: Readonly<Record<string, string>> }]} */ (found[0]);
  return value.alias?.[word] ?? id;
}

/**
 * A warning for each stored ID that points at no slide heading or answer (its paragraph was deleted, or it was
 * pasted elsewhere). Called after the whole tab is read.
 * @param {ReadContext} ctx @param {Origin} at
 */
export function warnUnused(ctx, at) {
  const unused = ctx.named?.unused() ?? [];
  if (unused.length === 0) return;
  const names = [
    ...new Set(unused.map((/** @type {import("./named-ids.js").RangeEntry} */ e) => `fw1:${e.kind}:${e.id}`)),
  ].join(', ');
  ctx.issues.warn(
    at,
    `Stored IDs that point at no slide heading or answer (deleted with their text?): ${names}.`,
    null,
  );
}

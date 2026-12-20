// What a reference to an entity shows in text (structured-content.md §2.5, §6.0): the model's `display` as the HTML
// of reference kinds. A term is a label with an optional title and link; a picture is an `<img>` of a code picture
// with its alt text and size, the HTML reference images of `references/` have. Values come from `project` only.
import type { JsonValue } from '@foliwake/indexed-file';
import { type Display, displayText, type Model, type RefTarget } from '@foliwake/tabular-core';

import type { ReferenceData } from './reference-resolve.js';
import { REFERENCE_LIMITS } from './references.js';
import { checkLinkUrl } from './urls.js';

type TermDisplay = Extract<Display, { kind: 'term' }>;
type ImageDisplay = Extract<Display, { kind: 'image' }>;

/** How a reference is written: its form, and whether it sits inside a link. */
export interface WrittenForm {
  form: 'code' | 'link';
  insideLink: boolean;
}

/** One reference's projected values, with the target each `ref` field it shows was found at. */
export interface Shown {
  model: Model;
  values: Record<string, JsonValue>;
  targets: ReadonlyMap<string, RefTarget>;
}

function termFields(display: TermDisplay, written: WrittenForm): string[] {
  const label = written.form === 'link' ? null : display.label;
  const href = written.insideLink ? null : display.href;
  return [label, display.title, href].filter((name): name is string => name !== null);
}

/** A picture shows its image and size; its alt text, unless the link form keeps the author's text as the alt. */
function imageFields(display: ImageDisplay, written: WrittenForm): string[] {
  const alt = written.form === 'link' ? null : display.alt;
  return [display.image, alt, display.width, display.height].filter((name): name is string => name !== null);
}

/**
 * The display fields one reference shows, in display order, and nothing it does not show. Projection and `took` read
 * this one list, so an edit of a field the reference does not show changes neither. A link whose term display has
 * only a label shows no field: its use has `fields: []` and binds only the entity's existence.
 */
export function shownFields(display: Display, written: WrittenForm): string[] {
  const names = display.kind === 'term' ? termFields(display, written) : imageFields(display, written);
  return [...new Set(names)];
}

/** The text of a projected value: a `ref` shows its target's text (its label, or the alt of a picture). */
export function textOf(shown: Shown, name: string | null): string | null {
  if (name === null || !Object.hasOwn(shown.values, name)) return null;
  const value = shown.values[name];
  if (value === null || value === undefined) return null;
  const target = shown.targets.get(name);
  if (target === undefined) return String(value);
  const inner = (value as Record<string, JsonValue>)[displayText(target.model.display!)];
  return inner === null || inner === undefined ? null : String(inner);
}

/** The bounds of a picture's width and height: those of reference images. */
export const IMAGE_SIDE = REFERENCE_LIMITS.imageSide;

/** True for a width or height a picture may have: a whole number from 1 to IMAGE_SIDE. */
export function pictureSideFits(value: JsonValue): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= IMAGE_SIDE;
}

/** The link of a term, checked as a page's links are; null without one, `refused` for one a page may not use. */
export function termHref(shown: Shown): { href: string | null } | { refused: true } {
  const href = textOf(shown, (shown.model.display as TermDisplay).href);
  if (href === null) return { href: null };
  const checked = checkLinkUrl(href);
  return checked.ok ? { href: checked.href } : { refused: true };
}

/** A term display: its texts from the projected values of the shown fields, and its checked link. */
export function termData(
  shown: Shown,
  written: WrittenForm & { collection: string; key: string },
  ref: string,
  href: string | null,
): ReferenceData {
  const display = shown.model.display as TermDisplay;
  const text = written.form === 'link' ? null : (textOf(shown, display.label) ?? written.key);
  return { render: 'term', kind: written.collection, ref, text, title: textOf(shown, display.title), href };
}

/** A whole number of a projected value for an `<img>` size; absent without one. */
function size(shown: Shown, name: string | null, attribute: 'width' | 'height') {
  const value = name === null ? null : shown.values[name];
  return typeof value === 'number' ? { [attribute]: value } : {};
}

/**
 * A picture display: the `<img>` of reference images. Its alt text is the link text of `[text](kind:key)`, else the
 * alt field's text, else the key, as for reference images.
 */
export function imageData(
  shown: Shown,
  written: WrittenForm & { collection: string; key: string; linkText: string },
  ref: string,
  src: string,
): ReferenceData {
  const display = shown.model.display as ImageDisplay;
  const alt = written.form === 'link' ? written.linkText : (textOf(shown, display.alt) ?? written.key);
  const sizes = { ...size(shown, display.width, 'width'), ...size(shown, display.height, 'height') };
  return { render: 'image', kind: written.collection, ref, src, alt, ...sizes };
}

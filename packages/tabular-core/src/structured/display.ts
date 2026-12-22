// A model's `display` (docs/contracts/structured-content.md §2.5): what a reference in text shows. A term (a
// label, an optional title and link) or a picture (an image, its alt text, an optional size). Each member names a
// field; every field it names is read by visitors, so each must be public.
import { has, invalid, isObject, type Json, member, notPublic, objectAt } from './json-reader.js';
import type { FieldType, ModelField } from './model-field.js';
import type { Model } from './model.js';

export type Display =
  | { kind: 'term'; label: string; title: string | null; href: string | null }
  | { kind: 'image'; image: string; alt: string; width: string | null; height: string | null };

/** Field types a text of a display may come from. */
const TEXT_TYPES: FieldType[] = ['string', 'int', 'decimal', 'date', 'datetime'];

/** The types each display member accepts. A `ref` shows its target's text: the label, or the alt of a picture. */
const ACCEPTS: Record<string, FieldType[]> = {
  label: [...TEXT_TYPES, 'ref'],
  title: [...TEXT_TYPES, 'ref'],
  alt: [...TEXT_TYPES, 'ref'],
  href: ['url'],
  image: ['file'],
  width: ['int'],
  height: ['int'],
};

/** The model field a display member names: it exists, has an accepted type, and is public. */
function displayField(model: Model, value: Json | undefined, path: string, role: string): string {
  const field: ModelField | undefined = model.fields.find((f) => f.name === value);
  if (typeof value !== 'string' || field === undefined) throw invalid(path, 'must name a field of this model');
  if (!ACCEPTS[role]!.includes(field.type)) {
    throw invalid(path, `"${field.name}" is a ${field.type} field; ${role} takes ${ACCEPTS[role]!.join(', ')}`);
  }
  if (!field.public) throw notPublic(path, `"${field.name}" is shown to visitors, so it must say "public": true`);
  if (role === 'image' && field.file?.kinds != null && !field.file.kinds.includes('image')) {
    throw invalid(path, `"${field.name}" names no pictures (its kinds leave out image)`);
  }
  return field.name;
}

function optionalField(model: Model, object: Record<string, Json>, role: string, path: string): string | null {
  return has(object, role) ? displayField(model, object[role], member(path, role), role) : null;
}

/** The member of a display whose value is its text: a term's label, a picture's alt. */
export function displayText(display: Display): string {
  return display.kind === 'term' ? display.label : display.alt;
}

/** Fields of the display, in a fixed order: what `project` is called with for a reference in text. */
export function displayFields(display: Display): string[] {
  const names =
    display.kind === 'term'
      ? [display.label, display.title, display.href]
      : [display.image, display.alt, display.width, display.height];
  return [...new Set(names.filter((name): name is string => name !== null))];
}

export function displayAt(value: Json | undefined, model: Model, path: string): Display {
  if (isObject(value) && has(value, 'image')) {
    const object = objectAt(value, path, ['image', 'alt'], ['width', 'height']);
    return {
      kind: 'image',
      image: displayField(model, object.image, member(path, 'image'), 'image'),
      alt: displayField(model, object.alt, member(path, 'alt'), 'alt'),
      width: optionalField(model, object, 'width', path),
      height: optionalField(model, object, 'height', path),
    };
  }
  const object = objectAt(value, path, ['label'], ['title', 'href']);
  return {
    kind: 'term',
    label: displayField(model, object.label, member(path, 'label'), 'label'),
    title: optionalField(model, object, 'title', path),
    href: optionalField(model, object, 'href', path),
  };
}

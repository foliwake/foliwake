// A model, `models/<name>.json` in site code (docs/contracts/structured-content.md §2): the fields of one kind of
// entity, which of them is the key, which are public, and what a reference in text shows. Strict: every refusal
// names its JSON path. Nothing here reads a row.
import { looksPersonal } from '../personal.js';
import { decodeSegment } from '../normalize.js';
import { type Display, displayAt } from './display.js';
import {
  has,
  inFile,
  invalid,
  item,
  type Json,
  listAt,
  matchAt,
  member,
  notPublic,
  objectAt,
  parseConfigJson,
  uniqueAt,
} from './json-reader.js';
import { fieldAt, type ModelField } from './model-field.js';
import { FIELD_NAME, FIELD_NAME_RULE, type LabelMap, labelAt, NAME, NAME_RULE } from './names.js';

export const MODEL_SCHEMA = 'foliwake-model/1';
export const MODEL_FIELDS = 64;

export interface Model {
  name: string;
  label: LabelMap | null;
  /** The key field's name; null for a keyless model. */
  key: string | null;
  fields: ModelField[];
  display: Display | null;
  acknowledgePersonal: string[];
}

const MODEL_MEMBERS = ['label', 'key', 'display', 'acknowledgePersonal'];

export function fieldOf(model: Model, name: string): ModelField | undefined {
  return model.fields.find((field) => field.name === name);
}

/** The index of a field in `fields`, for the JSON path of a refusal about it. */
export function fieldPath(model: Model, name: string): string {
  return item(
    '$.fields',
    model.fields.findIndex((field) => field.name === name),
  );
}

function fieldsAt(value: Json | undefined): ModelField[] {
  const fields = listAt(value, '$.fields', 1, MODEL_FIELDS).map((f, i) => fieldAt(f, item('$.fields', i)));
  uniqueAt(
    fields.map((field) => field.name),
    '$.fields',
  );
  return fields;
}

/** The key names one string field that is not localized, and that field must be public (it is in `data-ref`). */
function checkKey(model: Model): void {
  if (model.key === null) return;
  const field = fieldOf(model, model.key);
  if (field === undefined) throw invalid('$.key', `"${model.key}" is not a field of this model`);
  if (field.type !== 'string' || field.localized)
    throw invalid('$.key', 'must name a string field that is not localized');
  if (!field.public) throw notPublic('$.key', `the key field "${model.key}" must say "public": true`);
}

/** Names that P4 reads for one public field: its name and every segment of its JSON paths. */
function personalNames(field: ModelField): string[] {
  const segments = (field.paths ?? []).flatMap((pointer) => pointer.split('/').slice(1).map(decodeSegment));
  return [field.name, ...segments];
}

/** P4: a public field whose name looks personal needs `acknowledgePersonal`. A warning against accidents only. */
function checkPersonal(model: Model): void {
  for (const name of model.acknowledgePersonal) {
    if (fieldOf(model, name) === undefined) throw invalid('$.acknowledgePersonal', `"${name}" is not a field`);
  }
  for (const field of model.fields.filter((f) => f.public && !model.acknowledgePersonal.includes(f.name))) {
    const personal = personalNames(field).find(looksPersonal);
    if (personal === undefined) continue;
    throw notPublic(
      fieldPath(model, field.name),
      `"${personal}" looks like personal data (P4); make the field public only by listing "${field.name}" in ` +
        'acknowledgePersonal. This check warns against accidents; it cannot show that data is free of personal data',
    );
  }
}

function acknowledgedAt(value: Json | undefined): string[] {
  const names = listAt(value, '$.acknowledgePersonal', 1, MODEL_FIELDS).map((n, i) =>
    matchAt(n, item('$.acknowledgePersonal', i), FIELD_NAME, FIELD_NAME_RULE),
  );
  uniqueAt(names, '$.acknowledgePersonal');
  return names;
}

function modelAt(name: string, value: Json): Model {
  const object = objectAt(value, '$', ['schema', 'fields'], MODEL_MEMBERS);
  if (object.schema !== MODEL_SCHEMA) throw invalid('$.schema', `must be "${MODEL_SCHEMA}"`);
  const model: Model = {
    name,
    label: has(object, 'label') ? labelAt(object.label, '$.label') : null,
    key: has(object, 'key') ? matchAt(object.key, '$.key', FIELD_NAME, FIELD_NAME_RULE) : null,
    fields: fieldsAt(object.fields),
    display: null,
    acknowledgePersonal: has(object, 'acknowledgePersonal') ? acknowledgedAt(object.acknowledgePersonal) : [],
  };
  checkKey(model);
  checkPersonal(model);
  if (has(object, 'display')) model.display = displayAt(object.display, model, member('$', 'display'));
  return model;
}

/** Parses and checks `models/<name>.json`. Refusals read `models/<name>.json $.fields[2].type: …`. */
export function parseModel(name: string, text: string): Model {
  const file = `models/${name}.json`;
  return inFile(file, () => {
    if (!NAME.test(name)) throw invalid('$', `the model name must be ${NAME_RULE}`);
    return modelAt(name, parseConfigJson(text));
  });
}

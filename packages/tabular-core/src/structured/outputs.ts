// A collection's `outputs` (docs/contracts/structured-content.md §3.5): what is made from its rows. Every output lists
// its `fields`; there is no "all fields" default. A `lookup` is built (lookup-output.ts). The files come with later
// slices; their shape, their field lists and their key parts are checked now, so no output can be declared that the
// rule would refuse later.
import {
  has,
  intAt,
  invalid,
  isObject,
  item,
  type Json,
  type JsonObject,
  listAt,
  matchAt,
  member,
  notPublic,
  objectAt,
  uniqueAt,
} from './json-reader.js';
import { type LookupOutput, lookupAt } from './lookup-output.js';
import { FIELD_NAME, FIELD_NAME_RULE } from './names.js';

export type OutputKeyPart =
  { kind: 'field'; field: string } | { kind: 'geo'; lat: string; lng: string; bits: number; name: string };

export type Output =
  | LookupOutput
  | { format: 'json'; target: string; fields: string[] }
  | { format: 'fwix'; name: string; tag: string; fields: string[]; key: OutputKeyPart[] };

export const OUTPUTS = 16;
const OUTPUT_FIELDS = 64;
const TARGET = /^\/([a-z0-9][a-z0-9._-]{0,63}\/){0,15}[a-z0-9][a-z0-9._-]{0,63}\.json$/;
const FILE_NAME = /^[a-z0-9-]{1,32}$/;
const TAG = /^[a-z0-9][a-z0-9./-]{0,63}$/;

function fieldNamesAt(value: Json | undefined, path: string): string[] {
  const names = listAt(value, path, 1, OUTPUT_FIELDS).map((n, i) =>
    matchAt(n, item(path, i), FIELD_NAME, FIELD_NAME_RULE),
  );
  uniqueAt(names, path);
  return names;
}

/** `fields` is the one part whose absence is a publicness refusal: an output never exports "every field". */
function outputFieldsAt(object: JsonObject, path: string): string[] {
  if (!has(object, 'fields')) throw notPublic(path, 'an output lists the fields it exports in "fields"');
  return fieldNamesAt(object.fields, member(path, 'fields'));
}

function keyPartAt(value: Json, path: string): OutputKeyPart {
  if (typeof value === 'string') return { kind: 'field', field: matchAt(value, path, FIELD_NAME, FIELD_NAME_RULE) };
  const object = objectAt(value, path, ['geo', 'bits'], ['name']);
  const at = member(path, 'geo');
  const [lat, lng] = listAt(object.geo, at, 2, 2).map((v, i) => matchAt(v, item(at, i), FIELD_NAME, FIELD_NAME_RULE));
  const bits = intAt(object.bits, member(path, 'bits'), 2, 60);
  if (bits % 2 !== 0) throw invalid(member(path, 'bits'), 'must be even');
  const name = has(object, 'name') ? matchAt(object.name, member(path, 'name'), FIELD_NAME, FIELD_NAME_RULE) : 'cell';
  return { kind: 'geo', lat: lat!, lng: lng!, bits, name };
}

/** Key parts and geo inputs are exported too, so each must be one of the output's fields. */
function checkKeyInFields(key: OutputKeyPart[], fields: string[], path: string): void {
  key.forEach((part, i) => {
    const used = part.kind === 'field' ? [part.field] : [part.lat, part.lng];
    const missing = used.find((name) => !fields.includes(name));
    if (missing !== undefined) throw invalid(item(path, i), `"${missing}" is not one of the output's fields`);
  });
}

function outputAt(value: Json, path: string): Output {
  if (!isObject(value)) throw invalid(path, 'must be an object');
  if (value.format === 'json') {
    const object = objectAt(value, path, ['format', 'target'], ['fields']);
    const target = matchAt(object.target, member(path, 'target'), TARGET, 'a site path ending in ".json"');
    return { format: 'json', target, fields: outputFieldsAt(object, path) };
  }
  if (value.format === 'lookup') {
    const object = objectAt(value, path, ['format', 'target', 'languages', 'defaultLanguage'], ['fields']);
    return { ...lookupAt(object, path), fields: outputFieldsAt(object, path) };
  }
  if (value.format !== 'fwix') throw invalid(member(path, 'format'), 'must be "lookup", "json" or "fwix"');
  const object = objectAt(value, path, ['format', 'name', 'tag', 'key'], ['fields']);
  const fields = outputFieldsAt(object, path);
  const at = member(path, 'key');
  const key = listAt(object.key, at, 1, 8).map((p, i) => keyPartAt(p, item(at, i)));
  checkKeyInFields(key, fields, at);
  return {
    format: 'fwix',
    name: matchAt(object.name, member(path, 'name'), FILE_NAME, '1 to 32 of a-z, 0-9, "-"'),
    tag: matchAt(object.tag, member(path, 'tag'), TAG, '1 to 64 of a-z, 0-9, ".", "/", "-"'),
    fields,
    key,
  };
}

/** The outputs of a collection: targets and file names unique. */
export function outputsAt(value: Json | undefined, path: string): Output[] {
  const outputs = listAt(value, path, 1, OUTPUTS).map((o, i) => outputAt(o, item(path, i)));
  uniqueAt(
    outputs.map((o) => (o.format === 'fwix' ? o.name : o.target)),
    path,
  );
  return outputs;
}

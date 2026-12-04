// The declarative settings-schema vocabulary and
// its engine-owned validator. Schemas come from plugin descriptors and are
// checked before use (parseSchema); settings values are validated against
// them (validateSettings) before a plugin's own validateConfig sees them.
// `kind: 'server-path'` strings are resolved against the configuration
// file's directory; `kind: 'url'` must be http(s) without credentials.
import path from 'node:path';

import type { FieldDiagnostic, ObjectSchema, Schema } from './plugin-api.js';

export type { ArraySchema, BooleanSchema, IntegerSchema, ObjectSchema, Schema, StringSchema } from './plugin-api.js';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const PROPERTY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_DEPTH = 4;
const MAX_TEXT = 2000;

const KEYS: Readonly<Record<string, readonly string[]>> = {
  string: ['type', 'title', 'description', 'minLength', 'maxLength', 'enum', 'pattern', 'kind', 'default'],
  boolean: ['type', 'title', 'description'],
  integer: ['type', 'title', 'description', 'minimum', 'maximum'],
  array: ['type', 'title', 'description', 'items', 'maxItems'],
  object: ['type', 'title', 'properties', 'required'],
};

/** A schema definition from a descriptor, copied field by field, or its problems. */
export function parseSchema(value: unknown, where = 'configSchema', depth = 0): { schema: Schema | null; problems: string[] } {
  const problems: string[] = [];
  const fail = (problem: string) => ({ schema: null, problems: [problem] });
  if (!isRecord(value)) return fail(`${where} must be an object`);
  if (depth > MAX_DEPTH) return fail(`${where} nests deeper than ${MAX_DEPTH} levels`);
  const type = value.type;
  if (typeof type !== 'string' || !Object.hasOwn(KEYS, type)) return fail(`${where}.type must be one of ${Object.keys(KEYS).join(', ')}`);
  for (const key of Object.keys(value)) if (!KEYS[type].includes(key)) problems.push(`${where}: unknown key "${key}"`);
  const text = (key: string, required: boolean): string | undefined => {
    const v = value[key];
    if (v === undefined) {
      if (required) problems.push(`${where}.${key} is required`);
      return undefined;
    }
    if (typeof v !== 'string' || v.length > MAX_TEXT) {
      problems.push(`${where}.${key} must be a string of at most ${MAX_TEXT} characters`);
      return undefined;
    }
    return v;
  };
  const title = text('title', type !== 'object');
  const description = type === 'object' ? undefined : text('description', false);
  const common = { title: title ?? '', ...(description === undefined ? {} : { description }) };
  const count = (key: string): number | undefined => {
    const v = value[key];
    if (v === undefined) return undefined;
    if (!isCount(v)) {
      problems.push(`${where}.${key} must be a non-negative integer`);
      return undefined;
    }
    return v;
  };
  let schema: Schema | null = null;
  if (type === 'string') {
    schema = { type: 'string', ...common, ...parseStringBody(value, where, count, problems) };
  } else if (type === 'boolean') {
    schema = { type: 'boolean', ...common };
  } else if (type === 'integer') {
    const bound = (key: string): number | undefined => {
      const v = value[key];
      if (v === undefined) return undefined;
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) {
        problems.push(`${where}.${key} must be an integer`);
        return undefined;
      }
      return v;
    };
    const minimum = bound('minimum');
    const maximum = bound('maximum');
    schema = { type: 'integer', ...common, ...(minimum === undefined ? {} : { minimum }), ...(maximum === undefined ? {} : { maximum }) };
  } else if (type === 'array') {
    const maxItems = value.maxItems;
    if (!isCount(maxItems) || maxItems < 1) problems.push(`${where}.maxItems must be a positive integer (arrays are bounded)`);
    const items = parseSchema(value.items, `${where}.items`, depth + 1);
    problems.push(...items.problems);
    if (items.schema && isCount(maxItems)) schema = { type: 'array', ...common, items: items.schema, maxItems };
  } else {
    const parsed = parseObjectBody(value, where, depth);
    problems.push(...parsed.problems);
    if (parsed.schema) schema = { ...parsed.schema, ...(title === undefined ? {} : { title }) };
  }
  return problems.length ? { schema: null, problems } : { schema, problems };
}

type StringBody = Omit<Extract<Schema, { type: 'string' }>, 'type' | 'title' | 'description'>;

// The constraints of a string schema; its problems go to `problems`.
function parseStringBody(
  value: Record<string, unknown>,
  where: string,
  count: (key: string) => number | undefined,
  problems: string[],
): StringBody {
  const minLength = count('minLength');
  const maxLength = count('maxLength');
  let enumValues: string[] | undefined;
  if (value.enum !== undefined) {
    const list = value.enum;
    const strings = Array.isArray(list) && list.length > 0 && list.every((v): v is string => typeof v === 'string');
    if (strings) enumValues = [...list];
    else problems.push(`${where}.enum must be a non-empty list of strings`);
  }
  const pattern = parsePattern(value.pattern, where, problems);
  const kind = value.kind;
  const knownKind = kind === undefined || kind === 'text' || kind === 'server-path' || kind === 'url';
  if (!knownKind) problems.push(`${where}.kind must be text, server-path or url`);
  const body: StringBody = {
    ...(minLength === undefined ? {} : { minLength }),
    ...(maxLength === undefined ? {} : { maxLength }),
    ...(enumValues === undefined ? {} : { enum: enumValues }),
    ...(pattern === undefined ? {} : { pattern }),
    ...(kind === 'text' || kind === 'server-path' || kind === 'url' ? { kind } : {}),
  };
  const fallback = parseDefault(value.default, body, where, problems);
  return fallback === undefined ? body : { ...body, default: fallback };
}

function parsePattern(pattern: unknown, where: string, problems: string[]): string | undefined {
  if (pattern === undefined) return undefined;
  if (typeof pattern !== 'string') {
    problems.push(`${where}.pattern must be a string`);
    return undefined;
  }
  try {
    new RegExp(pattern, 'u');
    return pattern;
  } catch {
    problems.push(`${where}.pattern is not a valid regular expression`);
    return undefined;
  }
}

// `default`: the value a form starts with (the engine never fills it in), so it must be a valid value itself.
function parseDefault(fallback: unknown, body: StringBody, where: string, problems: string[]): string | undefined {
  if (fallback === undefined) return undefined;
  const out: FieldDiagnostic[] = [];
  const field = { type: 'string' as const, title: 'default', ...body };
  if (typeof fallback === 'string') validateValue(field, fallback, `${where}.default`, { configDir: '/' }, out);
  if (typeof fallback !== 'string' || out.length > 0) {
    problems.push(`${where}.default must be a string that is a valid value of the field`);
    return undefined;
  }
  return fallback;
}

function parseObjectBody(value: Record<string, unknown>, where: string, depth: number): { schema: ObjectSchema | null; problems: string[] } {
  const problems: string[] = [];
  const properties: Record<string, Schema> = {};
  if (!isRecord(value.properties)) return { schema: null, problems: [`${where}.properties must be an object`] };
  for (const [name, property] of Object.entries(value.properties)) {
    if (!PROPERTY.test(name)) problems.push(`${where}.properties: invalid property name ${JSON.stringify(name)}`);
    const parsed = parseSchema(property, `${where}.properties.${name}`, depth + 1);
    problems.push(...parsed.problems);
    if (parsed.schema) properties[name] = parsed.schema;
  }
  let required: string[] | undefined;
  if (value.required !== undefined) {
    const list = value.required;
    if (!Array.isArray(list) || !list.every((r): r is string => typeof r === 'string')) problems.push(`${where}.required must be a list of property names`);
    else {
      for (const name of list) if (!Object.hasOwn(value.properties, name)) problems.push(`${where}.required names unknown property "${name}"`);
      required = [...list];
    }
  }
  return { schema: problems.length ? null : { type: 'object', properties, ...(required === undefined ? {} : { required }) }, problems };
}

/** A descriptor's configSchema: an object schema of the vocabulary, or its problems. */
export function parseObjectSchema(value: unknown, where = 'configSchema'): { schema: ObjectSchema | null; problems: string[] } {
  if (!isRecord(value) || value.type !== 'object') return { schema: null, problems: [`${where} must be an object schema ({"type": "object", "properties": …})`] };
  const parsed = parseSchema(value, where);
  if (!parsed.schema || parsed.schema.type !== 'object') return { schema: null, problems: parsed.problems };
  return { schema: parsed.schema, problems: [] };
}

export interface SettingsContext {
  /** Directory `server-path` values resolve against (the configuration file's directory). */
  configDir: string;
}

export type SettingsResult = { ok: true; value: Record<string, unknown> } | { ok: false; diagnostics: FieldDiagnostic[] };

/** True when `value` is an http(s) URL without user name or password. */
export function isSafeUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
}

function validateValue(schema: Schema, value: unknown, field: string, ctx: SettingsContext, out: FieldDiagnostic[]): unknown {
  const fail = (message: string): undefined => {
    out.push({ field, code: 'SOURCE_CONFIG_INVALID', message });
    return undefined;
  };
  switch (schema.type) {
    case 'string': {
      if (typeof value !== 'string') return fail(`"${field}" must be a string`);
      if (schema.minLength !== undefined && value.length < schema.minLength) return fail(`"${field}" must have at least ${schema.minLength} character(s)`);
      if (schema.maxLength !== undefined && value.length > schema.maxLength) return fail(`"${field}" must have at most ${schema.maxLength} characters`);
      if (schema.enum && !schema.enum.includes(value)) return fail(`"${field}" must be one of ${schema.enum.join(', ')}`);
      if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) return fail(`"${field}" does not match the expected format`);
      if (schema.kind === 'url' && !isSafeUrl(value)) return fail(`"${field}" must be an http(s) URL without credentials`);
      if (schema.kind === 'server-path') {
        if (value.trim() === '' || value.includes('\0')) return fail(`"${field}" must name a server path`);
        return path.resolve(ctx.configDir, value);
      }
      return value;
    }
    case 'boolean':
      return typeof value === 'boolean' ? value : fail(`"${field}" must be true or false`);
    case 'integer': {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return fail(`"${field}" must be an integer`);
      if (schema.minimum !== undefined && value < schema.minimum) return fail(`"${field}" must be at least ${schema.minimum}`);
      if (schema.maximum !== undefined && value > schema.maximum) return fail(`"${field}" must be at most ${schema.maximum}`);
      return value;
    }
    case 'array': {
      if (!Array.isArray(value)) return fail(`"${field}" must be a list`);
      if (value.length > schema.maxItems) return fail(`"${field}" may list at most ${schema.maxItems} item(s)`);
      return value.map((item, i) => validateValue(schema.items, item, `${field}[${i}]`, ctx, out));
    }
    case 'object': {
      if (!isRecord(value)) return fail(`"${field}" must be an object`);
      return validateObject(schema, value, field, ctx, out);
    }
  }
}

function validateObject(schema: ObjectSchema, value: Record<string, unknown>, prefix: string, ctx: SettingsContext, out: FieldDiagnostic[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const name = (key: string): string => (prefix ? `${prefix}.${key}` : key);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(schema.properties, key)) out.push({ field: name(key), code: 'SOURCE_CONFIG_INVALID', message: `unknown setting "${name(key)}"` });
  }
  for (const key of schema.required ?? []) {
    if (value[key] === undefined) out.push({ field: name(key), code: 'SOURCE_CONFIG_INVALID', message: `"${name(key)}" is required` });
  }
  for (const [key, property] of Object.entries(schema.properties)) {
    if (value[key] === undefined) continue;
    result[key] = validateValue(property, value[key], name(key), ctx, out);
  }
  return result;
}

/**
 * Validates `value` against an already checked object schema: unknown keys
 * are rejected, `server-path` values come back absolute.
 */
export function validateSettings(schema: ObjectSchema, value: unknown, ctx: SettingsContext): SettingsResult {
  const diagnostics: FieldDiagnostic[] = [];
  if (!isRecord(value)) return { ok: false, diagnostics: [{ field: 'settings', code: 'SOURCE_CONFIG_INVALID', message: '"settings" must be an object' }] };
  const result = validateObject(schema, value, '', ctx, diagnostics);
  return diagnostics.length ? { ok: false, diagnostics } : { ok: true, value: result };
}

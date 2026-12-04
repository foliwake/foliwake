// The declarative settings vocabulary of the plugin contract (§3): a
// JSON-Schema-compatible subset — object, string, boolean, integer, enum,
// bounded arrays, required fields, lengths/ranges and descriptions — plus the
// engine's `kind` hint for strings (`server-path`, `url`).
//
// This module types that vocabulary, fills defaults and performs the same
// structural checks in the browser so the operator sees mistakes before a
// request. The server stays authoritative: plugin `validateConfig` adds
// semantic diagnostics that only the server can produce.

interface BaseSchema {
  title?: string;
  description?: string;
}

export interface StringSchema extends BaseSchema {
  type: 'string';
  enum?: string[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  kind?: 'text' | 'server-path' | 'url';
  default?: string;
}

export interface IntegerSchema extends BaseSchema {
  type: 'integer';
  minimum?: number;
  maximum?: number;
  enum?: number[];
  default?: number;
}

export interface BooleanSchema extends BaseSchema {
  type: 'boolean';
  default?: boolean;
}

export interface ArraySchema extends BaseSchema {
  type: 'array';
  items: FieldSchema;
  minItems?: number;
  maxItems?: number;
  default?: unknown[];
}

export interface ObjectSchema extends BaseSchema {
  type: 'object';
  properties: Record<string, FieldSchema>;
  required?: string[];
  additionalProperties?: false;
}

export type FieldSchema = StringSchema | IntegerSchema | BooleanSchema | ArraySchema | ObjectSchema;

/** Field path → message. Paths are dotted: `settings.mapping.titleField`, array items `contentTypes.0`. */
export type FieldErrors = Record<string, string>;

export function isSupported(schema: unknown): schema is FieldSchema {
  if (!schema || typeof schema !== 'object') return false;
  const type = (schema as { type?: unknown }).type;
  return type === 'string' || type === 'integer' || type === 'boolean' || type === 'array' || type === 'object';
}

/** Initial value for a new field / source from schema defaults. Required strings start empty. */
export function defaultValue(schema: FieldSchema): unknown {
  switch (schema.type) {
    case 'string':
      return schema.default ?? (schema.enum && schema.enum.length > 0 ? schema.enum[0] : '');
    case 'integer':
      return schema.default ?? schema.minimum ?? undefined;
    case 'boolean':
      return schema.default ?? false;
    case 'array':
      return schema.default ? [...schema.default] : [];
    case 'object': {
      const out: Record<string, unknown> = {};
      const required = new Set(schema.required ?? []);
      for (const [name, child] of Object.entries(schema.properties)) {
        const value = defaultValue(child);
        if (value !== undefined && (required.has(name) || child.type === 'boolean' || 'default' in child)) out[name] = value;
      }
      return out;
    }
  }
}

function join(path: string, key: string | number): string {
  return path ? `${path}.${key}` : String(key);
}

const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === '';

/** A value someone entered: not empty, a non-empty list, or a group with such a value. */
export function hasValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.values(value).some(hasValue);
  return !isEmpty(value);
}

/**
 * Structural validation of `value` against `schema`. Returns errors by path
 * (prefixed with `basePath`). An unknown property is an error, as on the server.
 */
export function validateValue(schema: FieldSchema, value: unknown, basePath = '', label?: string): FieldErrors {
  const errors: FieldErrors = {};
  const name = label ?? schema.title ?? 'This field';
  switch (schema.type) {
    case 'string': {
      if (isEmpty(value)) break; // required-ness is checked by the parent object
      if (typeof value !== 'string') {
        errors[basePath] = `${name} must be text.`;
        break;
      }
      if (schema.enum && !schema.enum.includes(value)) errors[basePath] = `${name} must be one of: ${schema.enum.join(', ')}.`;
      else if (schema.minLength !== undefined && value.length < schema.minLength) errors[basePath] = `${name} needs at least ${schema.minLength} characters.`;
      else if (schema.maxLength !== undefined && value.length > schema.maxLength) errors[basePath] = `${name} allows at most ${schema.maxLength} characters.`;
      else if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors[basePath] = `${name} has an invalid format.`;
      else if (schema.kind === 'url') {
        try {
          const url = new URL(value);
          if (url.protocol !== 'https:' && url.protocol !== 'http:') errors[basePath] = `${name} must be an http(s) URL.`;
        } catch {
          errors[basePath] = `${name} must be a full URL, such as https://cms.example.com.`;
        }
      } else if (schema.kind === 'server-path' && value.includes('\0')) errors[basePath] = `${name} is not a valid path.`;
      break;
    }
    case 'integer': {
      if (isEmpty(value)) break;
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        errors[basePath] = `${name} must be a whole number.`;
        break;
      }
      if (schema.minimum !== undefined && value < schema.minimum) errors[basePath] = `${name} must be at least ${schema.minimum}.`;
      else if (schema.maximum !== undefined && value > schema.maximum) errors[basePath] = `${name} must be at most ${schema.maximum}.`;
      else if (schema.enum && !schema.enum.includes(value)) errors[basePath] = `${name} must be one of: ${schema.enum.join(', ')}.`;
      break;
    }
    case 'boolean':
      if (!isEmpty(value) && typeof value !== 'boolean') errors[basePath] = `${name} must be on or off.`;
      break;
    case 'array': {
      if (isEmpty(value)) {
        if (schema.minItems) errors[basePath] = `${name} needs at least ${schema.minItems} item(s).`;
        break;
      }
      if (!Array.isArray(value)) {
        errors[basePath] = `${name} must be a list.`;
        break;
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) errors[basePath] = `${name} needs at least ${schema.minItems} item(s).`;
      else if (schema.maxItems !== undefined && value.length > schema.maxItems) errors[basePath] = `${name} allows at most ${schema.maxItems} item(s).`;
      value.forEach((item, index) => {
        const itemPath = join(basePath, index);
        if (isEmpty(item) && schema.items.type !== 'object') errors[itemPath] = `Item ${index + 1} is empty.`;
        else Object.assign(errors, validateValue(schema.items, item, itemPath, `Item ${index + 1}`));
      });
      break;
    }
    case 'object': {
      const object = isEmpty(value) ? {} : value;
      if (typeof object !== 'object' || Array.isArray(object)) {
        errors[basePath] = `${name} must be a group of settings.`;
        break;
      }
      const record = object as Record<string, unknown>;
      for (const key of schema.required ?? []) {
        const child = schema.properties[key];
        const childValue = record[key];
        if (isEmpty(childValue) || (child?.type === 'array' && Array.isArray(childValue) && childValue.length === 0 && (child.minItems ?? 1) > 0)) {
          errors[join(basePath, key)] = `${child?.title ?? key} is required.`;
        }
      }
      for (const [key, childValue] of Object.entries(record)) {
        const child = schema.properties[key];
        const childPath = join(basePath, key);
        if (!child) {
          errors[childPath] = `Unknown setting “${key}”. It is not part of this plugin's settings.`;
          continue;
        }
        if (errors[childPath]) continue;
        Object.assign(errors, validateValue(child, childValue, childPath, child.title ?? key));
      }
      break;
    }
  }
  return errors;
}

/** Drop empty optional strings/numbers so the saved file stays minimal and `undefined` never reaches JSON. */
export function pruneEmpty(schema: ObjectSchema, value: Record<string, unknown>): Record<string, unknown> {
  const required = new Set(schema.required ?? []);
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const childSchema = schema.properties[key];
    if (isEmpty(child) && !required.has(key)) continue;
    if (childSchema?.type === 'object' && child && typeof child === 'object' && !Array.isArray(child)) {
      if (!required.has(key) && !hasValue(child)) continue; // an optional group nobody filled in: left out
      out[key] = pruneEmpty(childSchema, child as Record<string, unknown>);
    } else {
      out[key] = child;
    }
  }
  return out;
}

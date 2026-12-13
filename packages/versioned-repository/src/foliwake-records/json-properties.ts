// Reading store JSON: property access with JavaScript semantics on parsed, untyped values.

/**
 * `value[key]` with JavaScript property-access semantics for parsed JSON:
 * TypeError for null/undefined (as `value.key` throws), undefined for other
 * primitives.
 */
export function propertyOf(value: unknown, key: string): unknown {
  if (value === null || value === undefined) {
    throw new TypeError(`Cannot read properties of ${value} (reading '${key}')`);
  }
  if (typeof value !== 'object') return undefined;
  return (value as Record<string, unknown>)[key]; // an object (checked above): plain property read
}

/** `value?.[key]` for parsed JSON. */
export function optionalPropertyOf(value: unknown, key: string): unknown {
  return value === null || value === undefined ? undefined : propertyOf(value, key);
}

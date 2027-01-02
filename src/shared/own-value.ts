// Values by a name that somebody else chose, such as the name of a collection.

/** Own members only: a collection named "constructor" never finds what every object inherits. */
export function ownValue<T>(values: Readonly<Record<string, T>> | undefined, name: string): T | undefined {
  return values !== undefined && Object.hasOwn(values, name) ? values[name] : undefined;
}

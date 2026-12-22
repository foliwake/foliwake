// Entities of a derived version by identity (structured-content.md §5.2): `(collection, scope, key)`. The scope is
// the row's scope field, or "" when the collection has none.
import { type Collection, type EntityRow } from '@foliwake/tabular-core';

/** The scope a row of `collection` is in: its scope field's text, or "" without a scope. */
export function scopeOfRow(collection: Collection, row: EntityRow): string {
  if (collection.scope === null) return '';
  const value = Object.hasOwn(row, collection.scope.field) ? row[collection.scope.field] : null;
  return typeof value === 'string' ? value : '';
}

/** The entity of `key` in `scope`, or null. */
export function entityAt(
  entities: ReadonlyMap<string, ReadonlyMap<string, EntityRow>>,
  scope: string,
  key: string,
): EntityRow | null {
  return entities.get(scope)?.get(key) ?? null;
}

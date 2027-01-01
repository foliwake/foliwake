import {
  checkCollectionSite,
  COLLECTION_ENTITIES,
  type CollectionSite,
  fieldOf,
  KEY,
  type LeaksSecret,
  type Projected,
  project,
  type RefTarget,
} from '@foliwake/tabular-core';
import type { JsonValue } from '@foliwake/indexed-file';

import { entityAt } from './entity-rows.js';
import { type BoundCollection, loadPageEntities, type PageEntities } from './page-entities.js';
import {
  type Artifact,
  CollectionLookupError,
  isScope,
  objectOf,
  type PublicCollection,
  projectionVersion,
  type ReleasedCollections,
  type releaseStorage,
} from './release-storage.js';
import type { CollectionTables } from './table-source.js';

const RELEASE_BYTES = 64 * 1024 * 1024;

type Storage = ReturnType<typeof releaseStorage>;

export interface CollectionPreviewInput {
  config: CollectionSite;
  tables: Pick<CollectionTables, 'read'>;
  leaksSecret?: LeaksSecret;
}

function targetOf(bound: BoundCollection, entities: PageEntities, scope: string, name: string, key: string): RefTarget {
  const target = entities.collections.get(name);
  if (target?.kind !== 'derived')
    throw new CollectionLookupError('invalid', 'A public lookup reference target is unavailable.');
  const theirScope = target.collection.scope;
  if (theirScope !== null && theirScope.page !== bound.collection.scope?.page) {
    throw new CollectionLookupError('invalid', 'A public lookup reference needs a compatible scope.');
  }
  const targetScope = theirScope === null ? '' : scope;
  const row = entityAt(target.entities, targetScope, key);
  if (row === null) throw new CollectionLookupError('invalid', 'A public lookup reference target is missing.');
  return { collection: name, scope: targetScope, model: target.model, row };
}

export async function buildPublicRelease(storage: Storage, { config, tables, leaksSecret }: CollectionPreviewInput) {
  const checked = checkCollectionSite([...config.models.values()], [...config.collections.values()]);
  const enabled = [...checked.collections.values()].filter((collection) => collection.delivery);
  if (!enabled.length) throw new CollectionLookupError('invalid', 'No collections opt into keyed delivery.');
  const names = new Set(enabled.map(({ name }) => name));
  for (const collection of enabled) {
    const model = checked.models.get(collection.model)!;
    for (const name of collection.delivery!.fields) {
      const field = fieldOf(model, name)!;
      if (field.type === 'ref') names.add(field.collection!);
    }
  }
  const needed: CollectionSite = {
    ...checked,
    collections: new Map([...checked.collections].filter(([name]) => names.has(name))),
  };
  const entities = await loadPageEntities(needed, tables, 'en', leaksSecret ?? null);
  const output: ReleasedCollections = Object.create(null);
  let bytes = 0;
  for (const collection of enabled) {
    const bound = entities!.collections.get(collection.name);
    if (bound?.kind !== 'derived') {
      const why = bound?.kind === 'unavailable' ? bound.message : 'collection unavailable';
      throw new CollectionLookupError('invalid', `${collection.name}: ${why}`);
    }
    const { fields, languages, defaultLanguage } = collection.delivery!;
    const scoped = collection.scope !== null;
    const artifacts: Record<string, Artifact> = Object.create(null);
    for (const language of languages) {
      const rows: JsonValue[][] = [];
      for (const [scope, entries] of bound.entities) {
        if (!isScope(scope))
          throw new CollectionLookupError(
            'invalid',
            'A public lookup scope is too long or contains a control character.',
          );
        for (const [key, row] of entries) {
          const publicFields = project(bound.model, row, fields, {
            language,
            defaultLanguage,
            target: (field, targetKey) => targetOf(bound, entities!, scope, field.collection!, targetKey),
          });
          rows.push([scope, key, publicFields]);
        }
      }
      const artifact = await storage.writeArtifact(rows);
      bytes += artifact.bytes;
      if (bytes > RELEASE_BYTES)
        throw new CollectionLookupError('limit', 'Public lookup release exceeds its byte limit.');
      artifacts[language] = artifact;
    }
    const manifest = { fields, defaultLanguage, scoped, artifacts };
    output[collection.name] = { version: projectionVersion(manifest), ...manifest };
  }
  return output;
}

export const rowId = (scope: string, key: string) => JSON.stringify([scope, key]);

/** Reject a damaged projection as a unit, including any unexpected field in it. */
export function indexedProjection(value: unknown, collection: PublicCollection): ReadonlyMap<string, Projected> {
  const bad = () => new CollectionLookupError('damaged', 'A collection projection could not be verified.');
  if (!Array.isArray(value) || value.length > COLLECTION_ENTITIES) throw bad();
  const result = new Map<string, Projected>();
  for (const entry of value as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 3) throw bad();
    const [scope, key, fields] = entry as unknown[];
    if (
      !isScope(scope) ||
      collection.scoped !== (scope !== '') ||
      typeof key !== 'string' ||
      !KEY.test(key) ||
      !objectOf(fields) ||
      Object.keys(fields).length !== collection.fields.length ||
      !collection.fields.every((name) => Object.hasOwn(fields, name))
    )
      throw bad();
    const id = rowId(scope, key);
    if (result.has(id)) throw bad();
    result.set(id, fields as Projected);
  }
  return result;
}

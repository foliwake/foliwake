// P8: a new public schema needs acceptance. The schema digest is the SHA-256 of the canonical JSON of what a
// dataset exports: column names, types, rename sources, JSON paths, and for each file its key spec, payload kind,
// primary key and columns. The dataset document carries `acceptedSchema`; a different digest refuses the build.
import { createHash } from 'node:crypto';

import { canonicalJson } from '@foliwake/indexed-file';

import type { Dataset } from './dataset.js';
import { TabularError } from './errors.js';
import type { FilePlan } from './policy.js';

function schemaValue(dataset: Dataset, plans: FilePlan[]) {
  const columns = dataset.columns.map((c) => ({
    name: c.name,
    type: c.type,
    from: c.from,
    json: c.type === 'json' ? (c.paths ?? 'whole') : null,
  }));
  const files = plans.map((plan) => ({
    name: plan.file.name,
    key: plan.meta.key,
    payload: plan.meta.payload,
    primaryKey: plan.meta.primaryKey ?? null,
    columns: plan.columns.map((c) => c.name),
  }));
  return { schema: 'tabular-schema/1', columns, files };
}

/** `sha256:<hex>` of the dataset's exported schema. */
export function schemaDigest(dataset: Dataset, plans: FilePlan[]): string {
  const text = canonicalJson(schemaValue(dataset, plans));
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/** Refuses a build whose schema digest is not the accepted one. The message lists names, never values. */
export function requireAcceptedSchema(dataset: Dataset, plans: FilePlan[]): string {
  const digest = schemaDigest(dataset, plans);
  if (dataset.acceptedSchema === digest) return digest;
  const exported = dataset.columns.map((c) => c.name).join(', ');
  const was = dataset.acceptedSchema === null ? 'no acceptedSchema' : `acceptedSchema ${dataset.acceptedSchema}`;
  throw new TabularError(
    'SCHEMA_NOT_ACCEPTED',
    `dataset "${dataset.name}": the schema digest is ${digest} (the document has ${was}). Columns: ${exported}. ` +
      'Review what it exports, then copy the digest into acceptedSchema to accept it (P8).',
  );
}

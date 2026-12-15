// P8: a new public schema needs acceptance. The schema digest is the SHA-256 of the canonical JSON of what a
// dataset exports: column names, types, rename sources, JSON paths, and for each file its key spec, payload kind,
// primary key and columns. The dataset document carries `acceptedSchema`; a different digest refuses the build.
import { createHash } from 'node:crypto';

import { canonicalJson } from '@foliwake/indexed-file';

import type { Dataset } from './dataset.js';
import { TabularError } from './errors.js';
import { type FilePlan, planDataset } from './policy.js';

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

/** The proposed schema in a few lines, for the person who accepts it: names, types, sources, paths, keys. */
export function describeSchema(dataset: Dataset, plans: FilePlan[]): string {
  const column = (c: Dataset['columns'][number]) => {
    const from = c.from === c.name ? '' : ` from ${c.from}`;
    const json = c.type !== 'json' ? '' : c.paths === null ? ' (whole value)' : ` (${c.paths.join(', ')})`;
    return `${c.name}: ${c.type}${from}${json}`;
  };
  const keyPart = (k: FilePlan['meta']['key'][number]) =>
    k.type === 'geo' ? `${k.name}:geo(${k.lat}, ${k.lng}; ${k.bits} bits)` : `${k.name}:${k.type}`;
  const file = (plan: FilePlan) => {
    const primary = plan.meta.primaryKey === undefined ? '' : `; primary key ${plan.meta.primaryKey.join(', ')}`;
    const key = `${plan.meta.key.map(keyPart).join(', ')}${primary}`;
    const columns = plan.columns.map((c) => c.name).join(', ');
    return `file ${plan.file.name}: key ${key}; ${plan.meta.payload}; columns ${columns}`;
  };
  return [...dataset.columns.map(column), ...plans.map(file)].map((line) => `  ${line}`).join('\n');
}

/** A file plan of a dataset whose schema digest is the accepted one: the only plan a projector takes. */
export interface AcceptedFilePlan extends FilePlan {
  readonly schemaDigest: string;
  readonly accepted: true;
}

/** Freezes a plan and everything in it, also parts that are already frozen themselves. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** The plans acceptedPlans() issued: the identity a projector checks (a structural copy is not one). */
const ISSUED = new WeakSet<object>();

export function isAcceptedPlan(plan: object): boolean {
  return ISSUED.has(plan);
}

function issue(plan: AcceptedFilePlan): AcceptedFilePlan {
  ISSUED.add(plan);
  return plan;
}

/**
 * The accepted plans of a dataset: the policy (planDataset) and P8 on the same dataset, never on plans made
 * elsewhere. The plans are frozen, so what was accepted is what projects rows. The refusal lists the schema.
 */
export function acceptedPlans(dataset: Dataset): AcceptedFilePlan[] {
  const plans = planDataset(dataset);
  const digest = schemaDigest(dataset, plans);
  if (dataset.acceptedSchema === digest) {
    return plans.map((plan) => issue(deepFreeze({ ...plan, schemaDigest: digest, accepted: true as const })));
  }
  const was = dataset.acceptedSchema === null ? 'no acceptedSchema' : `acceptedSchema ${dataset.acceptedSchema}`;
  throw new TabularError(
    'SCHEMA_NOT_ACCEPTED',
    `dataset "${dataset.name}": the schema digest is ${digest} (the document has ${was}). It exports:\n` +
      `${describeSchema(dataset, plans)}\n` +
      'Review it, then copy the digest into acceptedSchema to accept it (P8).',
  );
}

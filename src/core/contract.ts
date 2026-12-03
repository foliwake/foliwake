// The contract of core over HTTP for clients outside this repository (the open CLI): the
// procedures with their kind, their input and output as JSON Schema, and one digest of all of it.
// tools/core-contract.mjs writes it to core-contract/; test/core/contract.test.js keeps the two equal.
// Rule while the API is 1: changes are additive only. Renaming or removing a procedure or an input
// field is API 2.
import { createHash } from 'node:crypto';

import { z } from 'zod';

import { coreRouter } from './router.js';

/** The version of core's HTTP API; `GET /api/version` answers it. */
export const CORE_API = 1;

export type ProcedureType = 'query' | 'mutation';

/** Procedure path (`sites.status`) → its kind. */
export type ProcedureManifest = Readonly<Record<string, ProcedureType>>;

export interface ProcedureSchemas {
  type: ProcedureType;
  /** JSON Schema of what a client sends; null: the procedure takes no input. */
  input: unknown;
  /** JSON Schema of the answer; null: the procedure declares none. */
  output: unknown;
}

interface ProcedureDef {
  _def: { type: string; inputs?: z.ZodType[]; output?: z.ZodType };
}

/** The router's procedures by path, sorted. At run time `_def.procedures` is flat. */
function procedures(): [string, ProcedureDef][] {
  const flat = coreRouter._def.procedures as unknown as Record<string, ProcedureDef>;
  return Object.entries(flat).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function typeOf(definition: ProcedureDef): ProcedureType {
  const { type } = definition._def;
  if (type !== 'query' && type !== 'mutation') throw new TypeError(`core has a ${type} procedure`);
  return type;
}

/** Each procedure's kind, from the router itself. */
export function procedureManifest(): ProcedureManifest {
  return Object.fromEntries(procedures().map(([name, definition]) => [name, typeOf(definition)]));
}

function jsonSchema(schema: z.ZodType | undefined, io: 'input' | 'output'): unknown {
  if (schema === undefined) return null;
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: 'throw' });
  return rest;
}

/** Each procedure's kind, input and output as JSON Schema. */
export function procedureSchemas(): Record<string, ProcedureSchemas> {
  return Object.fromEntries(
    procedures().map(([name, definition]) => [
      name,
      {
        type: typeOf(definition),
        input: jsonSchema(definition._def.inputs?.[0], 'input'),
        output: jsonSchema(definition._def.output, 'output'),
      },
    ]),
  );
}

/** JSON with object keys sorted at every level: the same contract always gives the same text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

/** The first 16 hex digits of the SHA-256 of the API version and every procedure's schemas. */
export function contractDigest(schemas: Record<string, ProcedureSchemas> = procedureSchemas()): string {
  const text = canonicalJson({ api: CORE_API, procedures: schemas });
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

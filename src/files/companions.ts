// The companion record `<data file>.companions.json`: which prepared files belong to a data file. Pure: it reads the
// record's bytes only; the provider checks that each named file exists (src/files/provider.ts).
//
//   { "schema": "data-companions/1", "companions": [{ "file": "troops.shp.zip", "kind": "shapefile-zip" }] }
import path from 'node:path';

import { preparedKind, preparedKindNames } from './prepared.js';

export const COMPANIONS_SCHEMA = 'data-companions/1';
export const COMPANIONS_SUFFIX = '.companions.json';

export interface Companion {
  /** Content-root-relative path. */
  name: string;
  kind: string;
  contentType: string;
}

export type CompanionsCheck =
  { ok: true; companions: Companion[] } | { ok: false; code: string; message: string; fix: string };

const EXAMPLE_ENTRY = '{"file": "troops.shp.zip", "kind": "shapefile-zip"}';
const EXAMPLE = `{"schema": "${COMPANIONS_SCHEMA}", "companions": [${EXAMPLE_ENTRY}]}`;
const SHAPE_FIX = `Write the record as ${EXAMPLE}.`;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The record of a data file (content-root-relative paths). */
export function companionsRecordOf(dataFile: string): string {
  return `${dataFile}${COMPANIONS_SUFFIX}`;
}

/** Pure: reads the bytes of `<data file>.companions.json`; `dataFile` is content-root-relative. */
export function parseCompanions(bytes: Uint8Array, dataFile: string): CompanionsCheck {
  const label = JSON.stringify(path.posix.basename(companionsRecordOf(dataFile)));
  const fail = (message: string, fix: string): CompanionsCheck => ({
    ok: false,
    code: 'CONTENT_DATA_COMPANION',
    message: `${label} ${message}.`,
    fix,
  });
  const record = parseJson(bytes);
  if (!isObject(record)) return fail('is not a JSON object', SHAPE_FIX);
  const unknown = Object.keys(record).find((key) => key !== 'schema' && key !== 'companions');
  if (unknown !== undefined) return fail(`has an unknown key "${unknown}"`, SHAPE_FIX);
  if (record.schema !== COMPANIONS_SCHEMA) return fail(`must have "schema": "${COMPANIONS_SCHEMA}"`, SHAPE_FIX);
  if (!Array.isArray(record.companions)) return fail('must have a "companions" list', SHAPE_FIX);
  const companions: Companion[] = [];
  for (const entry of record.companions) {
    const checked = checkEntry(entry, dataFile);
    if (typeof checked === 'string') return fail(checked, entryFix(checked));
    if (companions.some((other) => other.name === checked.name)) {
      return fail(`names "${path.posix.basename(checked.name)}" twice`, 'Name each companion file once.');
    }
    companions.push(checked);
  }
  return { ok: true, companions };
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// The fix that goes with a problem of one entry.
function entryFix(problem: string): string {
  if (problem.includes('unknown kind')) return `Use one of: ${preparedKindNames().join(', ')}.`;
  if (problem.includes('must end with')) return 'Rename the file, or correct its "kind".';
  if (problem.includes('same folder')) return 'Put the companion file next to the data file and write its name only.';
  if (problem.includes('hidden file')) return 'Rename the file so that its name does not start with ".".';
  return SHAPE_FIX;
}

// The companion of one entry, or what is wrong with it.
function checkEntry(entry: unknown, dataFile: string): Companion | string {
  if (!isObject(entry)) return 'has a companion that is not an object';
  const unknown = Object.keys(entry).find((key) => key !== 'file' && key !== 'kind');
  if (unknown !== undefined) return `has a companion with an unknown key "${unknown}"`;
  const { file, kind } = entry;
  if (typeof file !== 'string' || file === '') return 'has a companion without a "file" name';
  if (typeof kind !== 'string') return `has no "kind" for "${file}"`;
  const fileProblem = companionFileProblem(file);
  if (fileProblem !== null) return fileProblem;
  const prepared = preparedKind(kind);
  if (prepared === null) return `names an unknown kind "${kind}"`;
  if (!file.toLowerCase().endsWith(prepared.suffix)) return `names "${file}", which must end with "${prepared.suffix}"`;
  const name = path.posix.join(path.posix.dirname(dataFile), file);
  return { name, kind: prepared.kind, contentType: prepared.contentType };
}

// A companion is a plain file name in the data file's folder: no folders, no hidden or odd names.
function companionFileProblem(file: string): string | null {
  const shown = JSON.stringify(file);
  if (file.includes('/') || file.includes('\\')) return `names ${shown}, which is not in the same folder`;
  if (file.startsWith('.')) return `names ${shown}, a hidden file`;
  if (CONTROL.test(file)) return `names ${shown}, which contains control characters`;
  return null;
}
